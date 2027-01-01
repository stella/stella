import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DESKTOP_DICTATION_TRANSLATION_LANGUAGES } from "@stll/api-contract/desktop-dictation-cleanup";
import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { emit } = await import("@tauri-apps/api/event");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { DictationSetting } = await import("../src/mainview/DictationSetting");
const { DESKTOP_PLATFORM } =
  await import("../src/shared/use-clipboard-shortcut");

/** Yield one turn for mocked IPC promises inside act(). */
const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

// A native answer that lands after a test's last assertion still renders,
// and React schedules its effects; both settle before the DOM goes away.
afterEach(async () => {
  await act(drainReactScheduler);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await unregisterDomEnvironment();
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
  barPlacement: "floating",
  insertText: "paste",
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
  failureInputDevice: null,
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
  mockIPC(async (command, payload) => {
    const answered = await onCommand(command, payload);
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

const tabNames = {
  cleanup: defaultMessages.dictation.groups.cleanup,
  perApp: defaultMessages.dictation.perApp.group,
  transcription: defaultMessages.dictation.groups.transcription,
  words: defaultMessages.dictation.groups.wordsAndFixes,
};

const renderTab = async (
  tab: keyof typeof tabNames,
  ...args: Parameters<typeof renderSetting>
) => {
  const view = await renderSetting(...args);
  fireEvent.click(
    view.getByRole("tab", { name: (name) => name.startsWith(tabNames[tab]) }),
  );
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
  const { getByRole, findByText } = await renderTab(
    "transcription",
    ENABLED_SNAPSHOT,
  );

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
  const { getByRole } = await renderTab("transcription", {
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

test("Settings names the silent input and opens the microphone choice", async () => {
  const commands: { command: string; payload: unknown }[] = [];
  const view = await renderSetting(
    {
      ...ENABLED_SNAPSHOT,
      failure: "microphoneSilent",
      failureInputDevice: "Silent USB microphone",
    },
    (command, payload) => {
      commands.push({ command, payload });
      if (command === "dictation_notice_get_state") {
        return {
          fix: "chooseMicrophone",
          inputDevice: "Silent USB microphone",
          kind: "microphoneSilent",
          missing: null,
        };
      }
      return undefined;
    },
  );
  expect(view.getByRole("status").textContent).toBe(
    "No sound from Silent USB microphone.",
  );
  fireEvent.click(
    await view.findByRole("button", { name: "Choose microphone…" }),
  );
  expect(view.queryByText("Listening to Silent USB microphone.")).toBeNull();
  await waitFor(() => {
    expect(
      commands.filter(({ command }) => command.startsWith("dictation_notice")),
    ).toEqual([
      {
        command: "dictation_notice_get_state",
        payload: { kind: "microphoneSilent" },
      },
      {
        command: "dictation_notice_respond",
        payload: { action: "fix", kind: "microphoneSilent" },
      },
    ]);
  });
  expect(commands.map(({ command }) => command)).not.toContain(
    "permissions_open_settings",
  );
});

/** The switch's line says what cleanup learns about the app, everywhere. */
const cleanupDescription = `${defaultMessages.dictation.cleanup.description} ${defaultMessages.dictation.cleanup.toldAppKind}`;
/** Its line when no row below it says where the text goes. */
const cleanupInCloudDescription = `${cleanupDescription} ${defaultMessages.dictation.cleanupPlace.cloudDescription}`;

test("offers AI cleanup, on by default, with a truthful description", async () => {
  const { getByRole, getByText } = await renderTab("cleanup", ENABLED_SNAPSHOT);

  const region = getByRole("region", { name: tabNames.cleanup });
  const toggle = within(region).getByRole("switch", {
    name: defaultMessages.dictation.cleanup.title,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  const description = getByText(cleanupInCloudDescription);
  expect(
    getByText(defaultMessages.dictation.cleanupPlace.nowInCloud).closest("li"),
  ).toBe(toggle.closest("li"));
  expect(description.textContent).toContain("not the audio");
  expect(description.textContent).toContain(
    "through stella to your organization’s AI provider",
  );
  expect(description.textContent).toContain("stella does not store it");
  expect(description.textContent).not.toContain("stella AI");
});

test("the transcription row says speech stays on this computer and leaves cleanup to its own row", async () => {
  const { container } = await renderTab("transcription", ENABLED_SNAPSHOT);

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
    container.querySelector("#dictation-cleanup-detail")?.textContent,
  ).toContain("through stella to your organization’s AI provider");
});

test("turning cleanup off asks the native side and shows its answer", async () => {
  const calls: unknown[] = [];
  const { getByRole } = await renderTab(
    "cleanup",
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
  const { getByRole } = await renderTab(
    "transcription",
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
  const view = await renderTab(
    "cleanup",
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_cleanup_style") {
        return undefined;
      }
      picked.push(payload);
      return { ...ENABLED_SNAPSHOT, cleanupStyle: "notes" };
    },
  );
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
  const view = await renderTab(
    "cleanup",
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_translate_to") {
        return undefined;
      }
      asked.push(payload);
      return { ...ENABLED_SNAPSHOT, translateTo: "en" };
    },
  );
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
  const view = await renderTab("cleanup", {
    ...ENABLED_SNAPSHOT,
    cleanup: false,
  });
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

test.each(["focusUnconfirmed", "shortcutHeld", "aiNotPermitted"] as const)(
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
  const { getByRole, getByText } = await renderTab("cleanup", ENABLED_SNAPSHOT);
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
  const { getByRole } = await renderTab(
    "cleanup",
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
  const { queryByRole, getByRole } = await renderTab("cleanup", {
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
    const { getByRole } = await renderTab(
      "cleanup",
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
  const { getByRole, getByText } = await renderTab(
    "words",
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
  const { getByRole, getByText } = await renderTab(
    "words",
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
  const { queryByRole } = await renderTab("words", {
    ...ENABLED_SNAPSHOT,
    learnFromEdits: "unsupported",
  });
  expect(
    queryByRole("switch", {
      name: defaultMessages.dictation.learnFromEdits.title,
    }),
  ).toBeNull();
});

test("the dictation bar can move from floating to the status icon and back", async () => {
  const calls: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_bar_placement") {
      return undefined;
    }
    calls.push(payload);
    return {
      ...ENABLED_SNAPSHOT,
      barPlacement: calls.length === 1 ? "underIcon" : "floating",
    };
  });
  const { barPlacement } = defaultMessages.dictation;
  const trigger = view.getByRole("combobox", { name: barPlacement.title });
  expect(trigger.textContent).toContain(barPlacement.floating);
  const iconLabel =
    DESKTOP_PLATFORM === "mac"
      ? barPlacement.statusIconMac
      : barPlacement.statusIconPc;
  for (const name of [iconLabel, barPlacement.floating]) {
    const listbox = await openSelect(view, barPlacement.title);
    const option = within(listbox).getByRole("option", { name });
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
    });
    await waitFor(() => {
      expect(trigger.textContent).toContain(name);
    });
  }
  expect(calls).toEqual([
    { placement: "underIcon" },
    { placement: "floating" },
  ]);
});

test("dictation text insertion can switch from pasting to typing and back", async () => {
  const calls: unknown[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, (command, payload) => {
    if (command !== "dictation_set_insert_text") {
      return undefined;
    }
    calls.push(payload);
    return {
      ...ENABLED_SNAPSHOT,
      insertText: calls.length === 1 ? "type" : "paste",
    };
  });
  const { insertText } = defaultMessages.dictation;
  expect(view.getByText(insertText.description)).toBeTruthy();
  const trigger = view.getByRole("combobox", { name: insertText.title });
  expect(trigger.textContent).toContain(insertText.paste);
  for (const name of [insertText.type, insertText.paste]) {
    const listbox = await openSelect(view, insertText.title);
    const option = within(listbox).getByRole("option", { name });
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
    });
    await waitFor(() => {
      expect(trigger.textContent).toContain(name);
    });
  }
  expect(calls).toEqual([{ mode: "type" }, { mode: "paste" }]);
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

test.each(["retype", "fix"] as const)(
  "a taken %s shortcut offers the menu instead of shortcut instructions",
  async (kind) => {
    const view = await renderSetting({
      ...ENABLED_SNAPSHOT,
      [`${kind}ShortcutTaken`]: true,
    });
    const name = defaultMessages.dictation[kind].title;
    const warning = await view.findByText(/^Another app is using /u);
    expect(warning.textContent).toContain("Dictate menu");
    expect(
      view.getByRole("switch", { name }).getAttribute("aria-describedby"),
    ).toBe(warning.id);
    expect(view.queryByRole("button", { name })).toBeNull();
  },
);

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

test("a pending fix explains the empty list beside the delete action", async () => {
  const view = await renderTab("words", ENABLED_SNAPSHOT, (command) =>
    command === "dictation_learned_get"
      ? { fixes: [{ from: "zapis", seen: 1, status: "learning", to: "Zápis" }] }
      : undefined,
  );
  const { learned } = defaultMessages.dictation;
  expect(await view.findByText(learned.empty)).toBeTruthy();
  expect(view.getByRole("button", { name: learned.delete })).toBeTruthy();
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
    await renderTab("words", ENABLED_SNAPSHOT, (called, payload) => {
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
  fireEvent.click(await view.findByRole("tab", { name: tabNames.words }));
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
  fireEvent.click(await view.findByRole("tab", { name: tabNames.words }));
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
  fireEvent.click(await view.findByRole("tab", { name: tabNames.words }));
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

test.each([
  ["a cloud override", false, "on", "notConnected", true],
  [
    "the general choice already uses cleanup",
    true,
    "on",
    "notConnected",
    false,
  ],
  ["no override", false, null, "notConnected", false],
  ["cleanup explicitly off", false, "off", "notConnected", false],
  ["Claude Code available", false, "on", null, false],
  ["AI unavailable for this role", false, "on", "notPermitted", false],
  ["server update needed", false, "on", "serverUpdate", false],
] as const)(
  "per-app cloud notice for %s",
  async (_case, generalCleanup, override, cleanupComputerMiss, shown) => {
    const view = await renderTab("perApp", {
      ...ENABLED_SNAPSHOT,
      cleanup: generalCleanup,
      cleanupComputerMiss,
      appSettings: ["code", "email"].map((kind) => ({
        cleanup: override,
        language: null,
        target: { type: "kind", kind },
      })),
    });
    const notices = view.queryAllByText(
      defaultMessages.dictation.cleanupPlace.appCloud,
    );
    expect(notices.length).toBe(shown ? 1 : 0);
  },
);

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
  const { getByRole } = await renderTab(
    "perApp",
    { ...ENABLED_SNAPSHOT, appSettings: [code, mail] },
    (called, payload) => {
      if (called !== "dictation_set_app_settings") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, appSettings: [mail] };
    },
  );

  const region = getByRole("region", { name: tabNames.perApp });
  within(region).getByRole("combobox", {
    name: defaultMessages.dictation.perApp.title,
    description: defaultMessages.dictation.perApp.description,
  });
  fireEvent.click(
    within(region).getByRole("button", {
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
    const { container } = await renderTab("transcription", {
      ...ENABLED_SNAPSHOT,
      ...overrides,
    });

    expect(container.querySelector("#dictation-language") !== null).toBe(shown);
  },
);

test("automatic dictation language names the languages of this computer", async () => {
  const { container } = await renderTab("transcription", ENABLED_SNAPSHOT);

  const input = container.querySelector<HTMLInputElement>(
    "#dictation-language",
  );
  expect(input?.value).toBe("Automatic (Čeština and English)");
});

test("a chosen dictation language is shown in its own name", async () => {
  const { container } = await renderTab("transcription", {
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
  const { getByText, queryByRole } = await renderTab(
    "transcription",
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

test("restoring cloud access waits for a new model offer", async () => {
  let available = true;
  const snapshot = () => ({
    ...ENABLED_SNAPSHOT,
    cloudAccess: available ? "available" : "unavailable",
    destination: available ? "cloud" : "local",
  });
  const pending = Promise.withResolvers<unknown>();
  let first = true;
  const view = await renderTab("transcription", snapshot(), async (command) => {
    if (command === "dictation_get_snapshot") {
      return snapshot();
    }
    if (command === "dictation_get_cloud_models") {
      if (first) {
        first = false;
        return CLOUD_MODELS;
      }
      return await pending.promise;
    }
    return undefined;
  });
  const model = "Voxtral Mini Transcribe";
  await view.findByText(model);
  for (const grant of [false, true]) {
    available = grant;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await nextMacrotask();
    });
    expect(view.queryByText(model)).toBeNull();
  }
  pending.resolve(CLOUD_MODELS);
  await view.findByText(model);
});

test("a region without a transcription model says so", async () => {
  const { getByRole } = await renderTab(
    "transcription",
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
  const region = getByRole("region", { name: tabNames.transcription });
  const group = within(region).getByRole("group", {
    name: defaultMessages.dictation.destination.title,
  });
  const note = within(region).getByRole("note");
  expect(note.id).toBeTruthy();
  expect(group.getAttribute("aria-describedby")?.split(" ")).toContain(note.id);
});

test("this computer keeps the local description and the model download", async () => {
  const view = await renderTab(
    "transcription",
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
  expect(destinations.getAttribute("aria-describedby")).toBe(
    "dictation-destination-detail",
  );
  expect(getByRole("button", { name: /Download/u })).toBeTruthy();
  expect(getByText(cleanupInCloudDescription)).toBeTruthy();
});

test("choosing stella AI asks the native side to transcribe there", async () => {
  const calls: unknown[] = [];
  const view = await renderTab(
    "transcription",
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
  const { getByText, queryByText } = await renderTab(
    "transcription",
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
  const { getByText, queryByRole } = await renderTab(
    "transcription",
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
  const view = await renderTab(
    "transcription",
    snapshot,
    (command, payload) => {
      if (command === "dictation_get_cloud_models") {
        return CLOUD_MODELS;
      }
      if (command === "dictation_set_cloud_model") {
        stored.push(payload);
        // The native side answers with the snapshot that now holds the pick.
        return { ...snapshot, cloudModel: "mistralai/voxtral-mini-transcribe" };
      }
      return undefined;
    },
  );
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
  const view = await renderTab(
    "transcription",
    snapshot,
    (command, payload) => {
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
    },
  );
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
  const view = await renderTab(
    "transcription",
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
  const region = view.container.querySelector("#dictation-cloud-model-region");
  expect(region?.textContent).toBe(destination.outsideRegion);
  expect(
    view
      .getByRole("combobox", { name: destination.model })
      .getAttribute("aria-describedby"),
  ).toBe("dictation-cloud-model-description dictation-cloud-model-region");
  expect(view.queryByRole("alert")).toBeNull();

  const models = await openSelect(view, destination.model);
  expect(
    within(models).getByRole("option", { name: "Voxtral Mini Transcribe" }),
  ).toBeTruthy();
});

test("a model whose provider keeps the audio is labeled and warned about when chosen", async () => {
  const view = await renderTab(
    "transcription",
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
  const warning = view.getByRole("alert");
  const summary = destination.retentionSummary.replace(
    "{provider}",
    "ElevenLabs",
  );
  expect(warning.textContent).toContain(summary);
  expect(
    view
      .getByRole("combobox", { name: destination.model })
      .getAttribute("aria-describedby"),
  ).toBe(warning.id);
  fireEvent.click(within(warning).getByRole("button", { name: summary }));
  expect(
    await view.findByText(
      destination.retainsDataWarning.replaceAll("{provider}", "ElevenLabs"),
    ),
  ).toBeTruthy();
});

test("a model outside the region whose provider keeps audio groups both notes below the select", async () => {
  const view = await renderTab(
    "transcription",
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
                outsideRegion: true,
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
    view.container.querySelector("#dictation-cloud-model-description"),
  ).toBeNull();
  const region = view.container.querySelector("#dictation-cloud-model-region");
  const warning = view.getByRole("alert");
  expect(region?.textContent).toBe(destination.outsideRegion);
  expect(region?.parentElement).toBe(warning.parentElement);
  expect(region?.nextElementSibling).toBe(warning);
  expect(
    view
      .getByRole("combobox", { name: destination.model })
      .getAttribute("aria-describedby"),
  ).toBe("dictation-cloud-model-region dictation-cloud-model-warning");
});

test("a model whose provider keeps the audio is never shown as the fallback", async () => {
  const view = await renderTab(
    "transcription",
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
  const { getByText, queryByRole, queryByText } = await renderTab(
    "transcription",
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
  const { getByRole } = await renderTab(
    "transcription",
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
  const { getByRole } = await renderTab("transcription", {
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
  const view = await renderTab("transcription", snapshot, (command) => {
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
      destination.retentionSummary.replace("{provider}", "ElevenLabs"),
    );
  });

  expect(view.queryByText(destination.cloudDescription)).toBeNull();
  const tab = view.getByRole("tab", {
    name: `${tabNames.transcription}, ${destination.retainsData}`,
  });
  expect(tab.getAttribute("aria-selected")).toBe("true");
  const listbox = await openSelect(view, destination.model);
  const other = within(listbox).getByRole("option", {
    name: "Voxtral Mini Transcribe",
  });
  await act(async () => {
    fireEvent.pointerDown(other, { pointerType: "mouse" });
    fireEvent.click(other);
  });

  await waitFor(() => {
    expect(
      view.getByRole("tab", { name: tabNames.transcription }),
    ).toBeTruthy();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByText(destination.cloudDescription)).toBeTruthy();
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
  const note = defaultMessages.dictation.holdKey.keyboardAction.replace(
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

  const detail = view.getByRole("button", {
    name: defaultMessages.dictation.keyMode.title,
  });
  fireEvent.click(detail);
  expect(
    await view.findByText(
      defaultMessages.dictation.keyMode.descriptionSpace.replaceAll(
        "{shortcut}",
        "fn",
      ),
    ),
  ).toBeTruthy();
  fireEvent.click(detail);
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
  const { findByRole, getByRole } = await renderTab(
    "words",
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_custom_words") {
        return undefined;
      }
      calls.push(payload);
      return { ...ENABLED_SNAPSHOT, customWords: sentWords(payload) };
    },
  );
  const region = getByRole("region", { name: customWords.group });
  const input = within(region).getByRole("textbox", {
    name: customWords.input,
    description: customWords.description,
  });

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
  expect(
    region.querySelector("#dictation-custom-words-detail")?.textContent,
  ).toContain("1 of 100");

  await act(async () => {
    fireEvent.click(remove);
  });

  expect(calls.at(-1)).toEqual({ words: [] });
});

test("a delayed removal leaves focus in the editor the user moved to", async () => {
  const saved = Promise.withResolvers<typeof ENABLED_SNAPSHOT>();
  const view = await renderTab(
    "words",
    {
      ...ENABLED_SNAPSHOT,
      customWords: [
        { word: "Alice", misheard: [] },
        { word: "Bob", misheard: [] },
      ],
    },
    async (command) =>
      command === "dictation_set_custom_words"
        ? await saved.promise
        : undefined,
  );
  const remove = view.getByRole("button", {
    name: customWords.remove.replace("{word}", "Alice"),
  });
  const input = view.getByRole("textbox", { name: customWords.input });
  remove.focus();
  fireEvent.click(remove);
  input.focus();
  await act(async () => {
    saved.resolve(ENABLED_SNAPSHOT);
    await nextMacrotask();
  });
  expect(document.activeElement).toBe(input);
});

test("a custom word already listed, whatever its case, is not sent again", async () => {
  const calls: unknown[] = [];
  const { findByRole, getByRole } = await renderTab(
    "words",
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
  const { getByRole } = await renderTab("words", {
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
  const { findByRole, getByRole, queryByRole } = await renderTab(
    "words",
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
  const { getByRole } = await renderTab(
    "words",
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
  const { findByText, getByRole } = await renderTab(
    "words",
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
    fireEvent.click(getByRole("button", { name: transfer.options }));
  });
  await act(async () => {
    fireEvent.click(getByRole("menuitem", { name: transfer.import }));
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
  const { getByRole } = await renderTab("words", {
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
  const { queryByText } = await renderTab("words", {
    ...ENABLED_SNAPSHOT,
    cleanup: false,
    destination: "local",
  });

  expect(queryByText(customWords.group)).not.toBeNull();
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
  const view = await renderTab(
    "cleanup",
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_cleanup_instructions") {
        return undefined;
      }
      saved.push(payload);
      return {
        ...ENABLED_SNAPSHOT,
        cleanupInstructions: asked(payload, "instructions"),
      };
    },
  );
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
  const view = await renderTab("cleanup", ENABLED_SNAPSHOT, () => undefined);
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
  const view = await renderTab(
    "cleanup",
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

test("a refused switch stays at its saved value and reports the failure", async () => {
  const view = await renderTab("cleanup", ENABLED_SNAPSHOT, (command) => {
    if (command === "dictation_set_cleanup") {
      throw new TypeError("Refused");
    }
    return undefined;
  });
  const toggle = view.getByRole("switch", {
    name: defaultMessages.dictation.cleanup.title,
  });
  fireEvent.click(toggle);
  expect((await view.findByRole("alert")).textContent).toBe(
    defaultMessages.clipboardSettings.errorSave,
  );
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

test("restoring saved instructions clears the refusal across tabs", async () => {
  const view = await renderTab("cleanup", ENABLED_SNAPSHOT, (command) => {
    if (command === "dictation_set_cleanup_instructions") {
      throw new TypeError("Refused");
    }
    return undefined;
  });
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  fireEvent.change(field, { target: { value: "Keep fragments." } });
  fireEvent.blur(field);
  await view.findByRole("alert");
  fireEvent.change(field, { target: { value: "" } });
  fireEvent.blur(field);
  fireEvent.click(view.getByRole("tab", { name: tabNames.words }));
  expect(view.queryByRole("alert")).toBeNull();
});

test("turning off cleanup discards a late refusal with its draft", async () => {
  const write = Promise.withResolvers<unknown>();
  const view = await renderTab("cleanup", ENABLED_SNAPSHOT, async (command) => {
    if (command === "dictation_set_cleanup_instructions") {
      return await write.promise;
    }
    return command === "dictation_set_cleanup"
      ? { ...ENABLED_SNAPSHOT, cleanup: false }
      : undefined;
  });
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  fireEvent.change(field, { target: { value: "Keep fragments." } });
  fireEvent.blur(field);
  fireEvent.click(
    view.getByRole("switch", { name: defaultMessages.dictation.cleanup.title }),
  );
  await waitFor(() => expect(field.isConnected).toBe(false));
  await act(async () => {
    write.reject(new TypeError("Refused"));
    await nextMacrotask();
  });
  fireEvent.click(view.getByRole("tab", { name: tabNames.words }));
  expect(view.queryByRole("alert")).toBeNull();
});

test("a refused save remains visible outside the editor until retry", async () => {
  const saved = Promise.withResolvers<unknown>();
  const writes: unknown[] = [];
  const view = await renderTab(
    "cleanup",
    ENABLED_SNAPSHOT,
    async (command, payload) => {
      if (command !== "dictation_set_cleanup_instructions") {
        return undefined;
      }
      writes.push(payload);
      return writes.length === 2
        ? { ...ENABLED_SNAPSHOT, cleanupInstructions: "Keep fragments." }
        : await saved.promise;
    },
  );
  const field = view.getByRole("textbox", { name: cleanupInstructions.title });
  fireEvent.change(field, { target: { value: "Keep fragments." } });
  fireEvent.blur(field);
  fireEvent.click(view.getByRole("tab", { name: tabNames.words }));
  saved.reject(new TypeError("Refused"));
  expect((await view.findByRole("alert")).textContent).toBe(
    defaultMessages.clipboardSettings.errorSave,
  );
  fireEvent.click(view.getByRole("tab", { name: tabNames.cleanup }));
  expect(view.getByRole("alert").textContent).toBe(
    cleanupInstructions.saveFailed,
  );
  fireEvent.click(view.getByRole("tab", { name: tabNames.words }));
  // The outgoing panel stays mounted through its exit transition.
  expect((await view.findByRole("alert")).textContent).toBe(
    defaultMessages.clipboardSettings.errorSave,
  );
  fireEvent.click(view.getByRole("tab", { name: tabNames.cleanup }));
  await act(async () => {
    fireEvent.blur(field);
    await nextMacrotask();
  });
  expect(writes).toEqual([
    { instructions: "Keep fragments." },
    { instructions: "Keep fragments." },
  ]);
  fireEvent.click(view.getByRole("tab", { name: tabNames.words }));
  expect(view.queryByRole("alert")).toBeNull();
});

test("instructions the native side refuses say so beside the field", async () => {
  const view = await renderTab("cleanup", ENABLED_SNAPSHOT, (command) => {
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
  const view = await renderTab(
    "cleanup",
    ENABLED_SNAPSHOT,
    (command, payload) => {
      if (command === "dictation_get_cleanup_models") {
        return CLEANUP_MODELS;
      }
      if (command !== "dictation_set_cleanup_model") {
        return undefined;
      }
      picked.push(payload);
      return { ...ENABLED_SNAPSHOT, cleanupModel: asked(payload, "model") };
    },
  );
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
  const view = await renderTab(
    "cleanup",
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
  const view = await renderTab(
    "cleanup",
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
  const view = await renderTab(
    "cleanup",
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
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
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
    },
  );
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
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      if (command !== "dictation_set_stop_phrases") {
        return undefined;
      }
      saved.push(payload);
      const choice = asked(payload, "choice");
      if (
        typeof choice === "object" &&
        choice !== null &&
        "phrases" in choice
      ) {
        throw new TypeError("a phrase needs at least two words");
      }
      return {
        ...ENABLED_SNAPSHOT,
        stopPhrases: {
          builtIn: ENABLED_SNAPSHOT.stopPhrases.builtIn,
          mode: "off",
        },
      };
    },
  );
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
  const view = await renderTab("cleanup", snapshot, (command, payload) => {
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
  fireEvent.click(
    view.getByRole("tab", { name: defaultMessages.dictation.groups.basics }),
  );
  // Each list has its own row: the stop phrases' field is untouched.
  const stop = view.getByRole("textbox", { name: stopPhrases.phrases });
  expect(stop instanceof HTMLTextAreaElement && stop.value).toBe("");
});

test("Windows says where the speech model runs, and why on the processor after a crash", async () => {
  const messages = defaultMessages.dictation.speechBackend;
  const crashed = await renderTab("transcription", {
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
  const failedNow = await renderTab("transcription", {
    ...ENABLED_SNAPSHOT,
    speechBackend: "cpuForThisSession",
  });
  await waitFor(() => {
    expect(failedNow.getByText(messages.cpuForThisSession)).toBeTruthy();
  });
  expect(failedNow.queryByText(messages.cpuAfterGpuCrash)).toBeNull();
  failedNow.unmount();

  const gpu = await renderTab("transcription", {
    ...ENABLED_SNAPSHOT,
    speechBackend: "gpu",
  });
  await waitFor(() => {
    expect(gpu.getByText(messages.gpu)).toBeTruthy();
  });
  gpu.unmount();

  // A Mac has no choice to show.
  const mac = await renderTab("transcription", ENABLED_SNAPSHOT);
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
  const view = await renderTab("cleanup", ENABLED_SNAPSHOT);
  expect(view.queryByRole("combobox", { name: cleanupPlace.title })).toBeNull();
  expect(view.getByText(cleanupInCloudDescription)).toBeTruthy();
  cleanup();

  const chosen = await renderTab("cleanup", {
    ...ENABLED_SNAPSHOT,
    cleanupPlace: "computer",
  });
  expect(
    chosen.getByRole("combobox", { name: cleanupPlace.title }),
  ).toBeTruthy();
  expect(chosen.getByRole("note").textContent).toBe(
    cleanupPlace.reason.notOffered,
  );
});

test("an older server names the feature that needs an update", async () => {
  const snapshot = { ...ENABLED_SNAPSHOT, cleanupComputerMiss: "serverUpdate" };
  const failed = await renderSetting({ ...snapshot, failure: "serverUpdate" });
  expect(failed.getByRole("status").textContent).toBe(
    defaultMessages.dictation.failure.serverUpdate,
  );
  cleanup();
  for (const cleanupPlaceChoice of ["automatic", "cloud", "computer"]) {
    const view = await renderTab("cleanup", {
      ...snapshot,
      cleanupPlace: cleanupPlaceChoice,
    });
    expect(view.getByText(cleanupPlace.reason.serverUpdate)).toBeTruthy();
    expect(view.queryByText(cleanupPlace.nowInCloud)).toBeNull();
    cleanup();
  }
});

test("a role without AI is told that no cleanup runs, not that the cloud does it", async () => {
  const withheld = { ...ENABLED_SNAPSHOT, cleanupComputerMiss: "notPermitted" };
  const view = await renderTab("cleanup", withheld);
  expect(view.getByText(cleanupPlace.reason.notPermitted)).toBeTruthy();
  expect(view.queryByText(cleanupPlace.nowInCloud)).toBeNull();
  expect(view.queryByRole("combobox", { name: cleanupPlace.title })).toBeNull();
  cleanup();

  const chosen = await renderTab("cleanup", {
    ...withheld,
    cleanupPlace: "computer",
  });
  expect(chosen.getByRole("note").textContent).toBe(
    cleanupPlace.reason.notPermitted,
  );
});

test("the speaker chooses where cleanup runs, and the line says where the text goes", async () => {
  const picked: unknown[] = [];
  const view = await renderTab(
    "cleanup",
    PLACED_SNAPSHOT,
    (command, payload) => {
      if (command !== "dictation_set_cleanup_place") {
        return undefined;
      }
      picked.push(payload);
      return { ...PLACED_SNAPSHOT, cleanupPlace: asked(payload, "place") };
    },
  );
  expect(view.getByText(cleanupPlace.claudeAndCloud)).toBeTruthy();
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
  expect(options[1]?.textContent).toBe(
    defaultMessages.agentSubscriptions.claudeCode.title,
  );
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
  const view = await renderTab("cleanup", { ...PLACED_SNAPSHOT, ...over });
  expect(placeDescription(view)?.textContent).toBe(
    cleanupPlace.cloudDescription,
  );
  expect(view.queryByRole("note")).toBeNull();
});

test("only the chosen model explains a switch from Claude Code to the cloud", async () => {
  const view = await renderTab(
    "cleanup",
    {
      ...PLACED_SNAPSHOT,
      cleanupModel: "anthropic::claude-sonnet-4-5",
    },
    (command) =>
      command === "dictation_get_cleanup_models" ? CLEANUP_MODELS : undefined,
  );
  const picker = await view.findByRole("combobox", {
    name: cleanupModel.title,
  });
  expect(view.getByText(cleanupPlace.modelCloud).closest("li")).toBe(
    picker.closest("li"),
  );
  expect(view.queryByText(cleanupPlace.nowInCloud)).toBeNull();
  expect(view.queryByText(cleanupPlace.claudeAndCloud)).toBeNull();
});

test("re-enabling cleanup waits for the current model list before naming a model", async () => {
  const snapshot = {
    ...PLACED_SNAPSHOT,
    cleanupModel: "anthropic::claude-sonnet-4-5",
  };
  const pending = Promise.withResolvers<unknown>();
  let reads = 0;
  const view = await renderTab(
    "cleanup",
    snapshot,
    async (command, payload) => {
      if (command === "dictation_get_cleanup_models") {
        reads += 1;
        return reads === 1 ? CLEANUP_MODELS : pending.promise;
      }
      if (command === "dictation_set_cleanup") {
        return { ...snapshot, cleanup: asked(payload, "enabled") };
      }
      return undefined;
    },
  );
  await view.findByText(cleanupPlace.modelCloud);
  const toggle = view.getByRole("switch", {
    name: defaultMessages.dictation.cleanup.title,
  });
  for (const enabled of [false, true]) {
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe(String(enabled)),
    );
  }
  expect(reads).toBe(2);
  expect(view.queryByRole("combobox", { name: cleanupModel.title })).toBeNull();
  expect(view.getByText(cleanupPlace.nowInCloud)).toBeTruthy();
  await act(async () => {
    pending.resolve({ models: [] });
    await pending.promise;
  });
  await view.findByText(cleanupModel.withdrawn);
  expect(view.queryByText(cleanupPlace.modelCloud)).toBeNull();
});

test("a withdrawn choice leaves the cloud notice on the location row", async () => {
  const view = await renderTab(
    "cleanup",
    {
      ...PLACED_SNAPSHOT,
      cleanupModel: "openai::gpt-5",
    },
    (command) =>
      command === "dictation_get_cleanup_models" ? CLEANUP_MODELS : undefined,
  );
  await view.findByText(cleanupModel.withdrawn);
  expect(view.getByText(cleanupPlace.nowInCloud).closest("li")).toBe(
    view.getByRole("combobox", { name: cleanupPlace.title }).closest("li"),
  );
  expect(view.queryByText(cleanupPlace.modelCloud)).toBeNull();
});

test("disabled cleanup has no transfer notice", async () => {
  const view = await renderTab("cleanup", {
    ...PLACED_SNAPSHOT,
    cleanup: false,
  });
  expect(view.queryByText(cleanupPlace.claudeAndCloud)).toBeNull();
  expect(view.queryByText(cleanupPlace.nowInCloud)).toBeNull();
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
    const view = await renderTab("cleanup", {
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
  const standing = await renderTab("cleanup", {
    ...PLACED_SNAPSHOT,
    cleanupComputerMiss: "notConnected",
    cleanupFallback: "slower",
    cleanupPlace: "computer",
  });
  expect(standing.getByText(cleanupPlace.nowInCloud)).toBeTruthy();
  expect(standing.getByRole("note").textContent).toBe(
    cleanupPlace.reason.notConnected,
  );
  cleanup();

  const connected = await renderTab("cleanup", {
    ...PLACED_SNAPSHOT,
    cleanupFallback: "notConnected",
    cleanupPlace: "computer",
  });
  expect(connected.queryByRole("note")).toBeNull();
});

test("a microphone link still lets the speaker leave Basics if device discovery fails", async () => {
  mockIPC((command) => {
    if (command === "dictation_get_snapshot") {
      return ENABLED_SNAPSHOT;
    }
    if (command === "dictation_learned_get") {
      return { fixes: [] };
    }
    return undefined;
  });
  let acknowledged = false;
  const content = () => (
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationSetting
        focus={acknowledged ? null : "microphone"}
        onFocusShown={() => {
          acknowledged = true;
        }}
      />
    </DesktopIntlProvider>
  );
  const view = render(content());
  const tab = await view.findByRole("tab", { name: tabNames.cleanup });
  fireEvent.click(tab);
  view.rerender(content());
  expect(tab.getAttribute("aria-selected")).toBe("true");
});

test("the microphone test asks the OS for missing access", async () => {
  const started = Promise.withResolvers<string>();
  const requests: unknown[] = [];
  mockIPC(
    (command, payload) => {
      if (command === "dictation_get_snapshot") {
        return ENABLED_SNAPSHOT;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB",
          devices: [],
        };
      }
      if (
        command === "dictation_test_microphone_start" &&
        payload &&
        "testId" in payload &&
        typeof payload["testId"] === "string"
      ) {
        started.resolve(payload["testId"]);
      }
      if (command === "permissions_request") {
        requests.push(payload);
      }
      return null;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DictationSetting />
    </DesktopIntlProvider>,
  );
  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  const testId = await started.promise;
  await act(async () => {
    await emit("dictation-microphone-level", {
      testId,
      device: "USB",
      finished: false,
      levelDb: -90,
      peakDb: -90,
      status: "accessNeeded",
    });
  });
  fireEvent.click(await view.findByRole("button", { name: mic.checkAccess }));
  await waitFor(() => expect(requests).toEqual([{ permission: "microphone" }]));
});

test("a microphone test waits for the selected device across tabs", async () => {
  const write = Promise.withResolvers<unknown>();
  const devices = {
    chosenMissing: null,
    defaultName: "Built in",
    devices: [{ id: "usb", name: "USB", bluetooth: false }],
  };
  let chosen: string | null = null;
  const starts: unknown[] = [];
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    async (command, payload) => {
      if (command === "dictation_get_microphones") {
        return { ...devices, chosen };
      }
      if (command === "dictation_set_microphone") {
        return await write.promise;
      }
      if (command === "dictation_test_microphone_start") {
        starts.push(payload);
      }
      return undefined;
    },
  );
  const mic = defaultMessages.dictation.microphone;
  const button = () => view.getByRole("button", { name: mic.test });
  await view.findByRole("combobox", { name: mic.title });
  const options = await openSelect(view, mic.title);
  const usb = within(options).getByRole("option", { name: "USB" });
  await act(async () => {
    fireEvent.pointerDown(usb, { pointerType: "mouse" });
    fireEvent.click(usb);
  });
  fireEvent.click(view.getByRole("tab", { name: tabNames.cleanup }));
  fireEvent.click(
    view.getByRole("tab", { name: defaultMessages.dictation.groups.basics }),
  );
  expect(button().getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    chosen = "usb";
    write.resolve({ ...devices, chosen });
    await nextMacrotask();
  });
  fireEvent.click(button());
  await waitFor(() =>
    expect(starts).toEqual([{ id: "usb", testId: expect.any(String) }]),
  );
});

test("returning to Basics keeps the microphone if a refresh fails", async () => {
  let reads = 0;
  const view = await renderSetting(ENABLED_SNAPSHOT, (command) => {
    if (command !== "dictation_get_microphones") {
      return undefined;
    }
    reads += 1;
    return reads === 1
      ? { chosen: null, chosenMissing: null, defaultName: "USB", devices: [] }
      : null;
  });
  const mic = { name: defaultMessages.dictation.microphone.test };
  await view.findByRole("button", mic);
  fireEvent.click(view.getByRole("tab", { name: tabNames.cleanup }));
  fireEvent.click(
    view.getByRole("tab", { name: defaultMessages.dictation.groups.basics }),
  );
  await waitFor(() => expect(reads).toBe(2));
  expect(view.getByRole("button", mic)).toBeTruthy();
});

test("returning to Basics waits for the previous microphone test to stop", async () => {
  const started = Promise.withResolvers<null>();
  const calls: string[] = [];
  const view = await renderSetting(ENABLED_SNAPSHOT, async (command) => {
    if (command === "dictation_get_microphones") {
      return {
        chosen: null,
        chosenMissing: null,
        defaultName: "USB",
        devices: [],
      };
    }
    if (command === "dictation_test_microphone_start") {
      calls.push("start");
      return await started.promise;
    }
    if (command === "dictation_test_microphone_stop") {
      calls.push("stop");
      return null;
    }
    return undefined;
  });
  const start = async () =>
    fireEvent.click(
      await view.findByRole("button", {
        name: defaultMessages.dictation.microphone.test,
      }),
    );
  await start();
  await waitFor(() => expect(calls).toEqual(["start"]));
  fireEvent.click(view.getByRole("tab", { name: tabNames.cleanup }));
  fireEvent.click(
    view.getByRole("tab", { name: defaultMessages.dictation.groups.basics }),
  );
  await start();
  await act(nextMacrotask);
  expect(calls).toEqual(["start"]);
  started.resolve(null);
  await waitFor(() => expect(calls).toEqual(["start", "stop", "start"]));
});

/**
 * Controls when each microphone-test event subscription resolves, delivers
 * events only to live listeners, and records every unlisten.
 */
const microphoneSubscriptionHarness = () => {
  type Entry = {
    event: string;
    eventId: number;
    handlerId: number;
    ready: PromiseWithResolvers<number>;
    live: boolean;
  };
  let nextEventId = 1;
  const entries = new Map<string, Entry>();
  const unlistened: { event: string; eventId: number }[] = [];

  const dispatch = (event: string, payload: unknown) => {
    const entry = entries.get(event);
    if (!entry?.live) {
      return;
    }
    const internals: unknown = Reflect.get(window, "__TAURI_INTERNALS__");
    if (typeof internals !== "object" || internals === null) {
      return;
    }
    const runCallback: unknown = Reflect.get(internals, "runCallback");
    if (typeof runCallback === "function") {
      Reflect.apply(runCallback, internals, [
        entry.handlerId,
        {
          event,
          id: entry.eventId,
          payload,
        },
      ]);
    }
  };

  const resolveSubscription = async (event: string) => {
    const entry = entries.get(event);
    if (!entry) {
      throw new TypeError(`Expected subscription for ${event}`);
    }
    await act(async () => {
      entry.live = true;
      entry.ready.resolve(entry.eventId);
      await nextMacrotask();
    });
    return entry.eventId;
  };

  const handleEventCommand = (command: string, payload: unknown): unknown => {
    if (
      command === "plugin:event|listen" &&
      typeof payload === "object" &&
      payload !== null
    ) {
      const event = Reflect.get(payload, "event");
      const handlerId = Reflect.get(payload, "handler");
      if (
        (event === "dictation-microphone-level" ||
          event === "dictation-microphone-test-ended") &&
        typeof handlerId === "number"
      ) {
        const eventId = nextEventId;
        nextEventId += 1;
        const ready = Promise.withResolvers<number>();
        entries.set(event, { event, eventId, handlerId, ready, live: false });
        return ready.promise;
      }
    }
    if (
      command === "plugin:event|unlisten" &&
      typeof payload === "object" &&
      payload !== null
    ) {
      const event = Reflect.get(payload, "event");
      const eventId = Reflect.get(payload, "eventId");
      if (typeof event === "string" && typeof eventId === "number") {
        const entry = entries.get(event);
        if (entry?.eventId === eventId) {
          entry.live = false;
        }
        unlistened.push({ event, eventId });
      }
      return null;
    }
    return undefined;
  };

  return {
    dispatch,
    entries,
    handleEventCommand,
    resolveSubscription,
    unlistened,
  };
};

test.each([
  [
    "level first",
    "dictation-microphone-level",
    "dictation-microphone-test-ended",
  ],
  [
    "ended first",
    "dictation-microphone-test-ended",
    "dictation-microphone-level",
  ],
])(
  "a microphone test waits for both listeners (%s) before an instant lid-closed failure",
  async (_order, firstEvent, secondEvent) => {
    const harness = microphoneSubscriptionHarness();
    const starts: unknown[] = [];
    const view = await renderSetting(
      ENABLED_SNAPSHOT,
      (command, payload): unknown => {
        const eventResult = harness.handleEventCommand(command, payload);
        if (eventResult !== undefined) {
          return eventResult;
        }
        if (command === "dictation_get_microphones") {
          return {
            chosen: null,
            chosenMissing: null,
            defaultName: "Built-in Microphone",
            devices: [
              {
                bluetooth: false,
                id: "coreaudio:BuiltInMicrophoneDevice",
                name: "Built-in Microphone",
              },
            ],
          };
        }
        if (command === "dictation_test_microphone_start") {
          starts.push(payload);
          const testId =
            typeof payload === "object" && payload !== null
              ? Reflect.get(payload, "testId")
              : undefined;
          // Instant failure: both events arrive right as start lands.
          harness.dispatch("dictation-microphone-level", {
            testId,
            device: null,
            finished: true,
            levelDb: -90,
            peakDb: -90,
            status: "lidClosed",
          });
          harness.dispatch("dictation-microphone-test-ended", testId);
          return null;
        }
        return undefined;
      },
    );

    const mic = defaultMessages.dictation.microphone;
    fireEvent.click(await view.findByRole("button", { name: mic.test }));
    await waitFor(() => {
      expect(harness.entries.has(firstEvent)).toBe(true);
      expect(harness.entries.has(secondEvent)).toBe(true);
    });

    await harness.resolveSubscription(firstEvent);
    expect(starts).toEqual([]);

    await harness.resolveSubscription(secondEvent);
    await waitFor(() => expect(starts).toHaveLength(1));
    await waitFor(() => {
      expect(
        view.getByText(defaultMessages.dictation.notice.lidClosedBody),
      ).toBeTruthy();
      expect(view.getByRole("button", { name: mic.test })).toBeTruthy();
    });
  },
);

test("a microphone test that ends without any reading says it stopped early, not no sound", async () => {
  const harness = microphoneSubscriptionHarness();
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command === "dictation_test_microphone_start") {
        const testId =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "testId")
            : undefined;
        harness.dispatch("dictation-microphone-test-ended", testId);
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
    expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
  });
  await harness.resolveSubscription("dictation-microphone-level");
  await harness.resolveSubscription("dictation-microphone-test-ended");

  await waitFor(() => {
    expect(view.getByText(mic.interrupted)).toBeTruthy();
    expect(
      view.queryByText("No sound from System default (USB Mic)."),
    ).toBeNull();
    expect(view.getByRole("button", { name: mic.test })).toBeTruthy();
  });
});

test("a dictation starting during a microphone test says it stopped early, not no sound", async () => {
  const harness = microphoneSubscriptionHarness();
  let activeTestId: unknown;
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command === "dictation_test_microphone_start") {
        activeTestId =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "testId")
            : undefined;
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
    expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
  });
  await harness.resolveSubscription("dictation-microphone-level");
  await harness.resolveSubscription("dictation-microphone-test-ended");
  await waitFor(() => expect(activeTestId).toEqual(expect.any(String)));

  await act(async () => {
    harness.dispatch("dictation-microphone-level", {
      testId: activeTestId,
      device: "USB Mic",
      finished: false,
      levelDb: -60,
      peakDb: -58,
      status: "listening",
    });
    harness.dispatch("dictation-microphone-test-ended", activeTestId);
    await nextMacrotask();
  });

  expect(view.getByText(mic.interrupted)).toBeTruthy();
  expect(view.queryByText(/No sound/u)).toBeNull();
  expect(view.getByRole("button", { name: mic.test })).toBeTruthy();
});

test("a refused microphone test start says it stopped early, not no sound", async () => {
  const harness = microphoneSubscriptionHarness();
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command === "dictation_test_microphone_start") {
        throw new Error("a dictation is recording");
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
    expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
  });
  await harness.resolveSubscription("dictation-microphone-level");
  await harness.resolveSubscription("dictation-microphone-test-ended");

  await waitFor(() => {
    expect(view.getByText(mic.interrupted)).toBeTruthy();
    expect(view.queryByText(/No sound/u)).toBeNull();
    expect(view.getByRole("button", { name: mic.test })).toBeTruthy();
  });
});

test("one failing subscription stops the microphone test early and cleans up the other listener", async () => {
  const harness = microphoneSubscriptionHarness();
  const testCalls: string[] = [];
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      if (
        command === "plugin:event|listen" &&
        typeof payload === "object" &&
        payload !== null &&
        Reflect.get(payload, "event") === "dictation-microphone-test-ended"
      ) {
        throw new TypeError("event listen failed");
      }
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command.startsWith("dictation_test_microphone_")) {
        testCalls.push(command);
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
  });
  const levelId = await harness.resolveSubscription(
    "dictation-microphone-level",
  );

  await waitFor(() => {
    expect(view.getByText(mic.interrupted)).toBeTruthy();
    expect(view.queryByText(/No sound/u)).toBeNull();
    expect(harness.unlistened).toContainEqual({
      event: "dictation-microphone-level",
      eventId: levelId,
    });
  });
  expect(testCalls).toEqual([]);
});

test("a late ended from the previous test does not stop a new microphone test", async () => {
  const harness = microphoneSubscriptionHarness();
  const startedIds: unknown[] = [];
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command === "dictation_test_microphone_start") {
        startedIds.push(
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "testId")
            : undefined,
        );
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  const startAndSubscribe = async () => {
    fireEvent.click(await view.findByRole("button", { name: mic.test }));
    await harness.resolveSubscription("dictation-microphone-level");
    await harness.resolveSubscription("dictation-microphone-test-ended");
  };

  await startAndSubscribe();
  await waitFor(() => expect(startedIds).toHaveLength(1));
  fireEvent.click(view.getByRole("button", { name: mic.stopTest }));

  await startAndSubscribe();
  await waitFor(() => expect(startedIds).toHaveLength(2));

  await act(async () => {
    harness.dispatch("dictation-microphone-test-ended", startedIds[0]);
    harness.dispatch("dictation-microphone-test-ended", undefined);
    await nextMacrotask();
  });

  expect(view.getByRole("button", { name: mic.stopTest })).toBeTruthy();
  expect(view.queryByText(mic.interrupted)).toBeNull();
});

test("a really silent microphone still says no sound", async () => {
  const harness = microphoneSubscriptionHarness();
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command === "dictation_test_microphone_start") {
        const testId =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "testId")
            : undefined;
        harness.dispatch("dictation-microphone-level", {
          testId,
          device: "USB Mic",
          finished: true,
          levelDb: -90,
          peakDb: -90,
          status: "silent",
        });
        harness.dispatch("dictation-microphone-test-ended", testId);
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
    expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
  });
  await harness.resolveSubscription("dictation-microphone-level");
  await harness.resolveSubscription("dictation-microphone-test-ended");

  await waitFor(() => {
    expect(view.getByText("No sound from USB Mic.")).toBeTruthy();
    expect(view.queryByText(mic.interrupted)).toBeNull();
  });
});

test("stopping a microphone test shows no sentence", async () => {
  const harness = microphoneSubscriptionHarness();
  let activeTestId: unknown;
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return {
          chosen: null,
          chosenMissing: null,
          defaultName: "USB Mic",
          devices: [],
        };
      }
      if (command === "dictation_test_microphone_start") {
        activeTestId =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "testId")
            : undefined;
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
    expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
  });
  await harness.resolveSubscription("dictation-microphone-level");
  await harness.resolveSubscription("dictation-microphone-test-ended");
  await waitFor(() => expect(activeTestId).toEqual(expect.any(String)));

  await act(async () => {
    harness.dispatch("dictation-microphone-level", {
      testId: activeTestId,
      device: "USB Mic",
      finished: false,
      levelDb: -60,
      peakDb: -58,
      status: "listening",
    });
    await nextMacrotask();
  });

  fireEvent.click(view.getByRole("button", { name: mic.stopTest }));
  await act(async () => {
    harness.dispatch("dictation-microphone-test-ended", activeTestId);
    await nextMacrotask();
  });

  expect(view.getByRole("button", { name: mic.test })).toBeTruthy();
  expect(view.queryByText(mic.interrupted)).toBeNull();
  expect(view.queryByText(/No sound/u)).toBeNull();
});

const INPUT_FIX_CASES = [
  {
    button: () => defaultMessages.dictation.notice.chooseMicrophone,
    failure: "lidClosed" as const,
    otherButton: () => /sound settings/iu,
    otherDevice: "USB Mic",
    otherFailure: "nothingHeard" as const,
  },
  {
    button: () =>
      DESKTOP_PLATFORM === "mac"
        ? defaultMessages.dictation.notice.openSettingsMac
        : defaultMessages.dictation.notice.openSettingsPc,
    failure: "microphone" as const,
    otherButton: () => /sound settings/iu,
    otherDevice: "USB Mic",
    otherFailure: "nothingHeard" as const,
  },
  {
    button: () => defaultMessages.dictation.notice.chooseMicrophone,
    failure: "microphoneSilent" as const,
    otherButton: () => /sound settings/iu,
    otherDevice: "USB Mic",
    otherFailure: "nothingHeard" as const,
  },
  {
    button: () =>
      DESKTOP_PLATFORM === "mac"
        ? defaultMessages.dictation.notice.openSoundMac
        : defaultMessages.dictation.notice.openSoundPc,
    failure: "nothingHeard" as const,
    otherButton: () => defaultMessages.dictation.notice.chooseMicrophone,
    otherDevice: "Other Mic",
    otherFailure: "lidClosed" as const,
  },
] as const;

type InputFixKind = (typeof INPUT_FIX_CASES)[number]["failure"];

const INPUT_FIX_BY_KIND = {
  lidClosed: "chooseMicrophone",
  microphone: "openSettings",
  microphoneSilent: "chooseMicrophone",
  nothingHeard: "openSound",
} as const satisfies Record<InputFixKind, string>;

const isInputFixKind = (value: unknown): value is InputFixKind =>
  value === "lidClosed" ||
  value === "microphone" ||
  value === "microphoneSilent" ||
  value === "nothingHeard";

const requestedNoticeKind = (payload: unknown): InputFixKind | null => {
  if (typeof payload !== "object" || payload === null || !("kind" in payload)) {
    return null;
  }
  return isInputFixKind(payload.kind) ? payload.kind : null;
};

test.each(INPUT_FIX_CASES)(
  "a repeated $failure failure after another notice within 30 s keeps its own button and action",
  async ({ button, failure, otherButton, otherDevice, otherFailure }) => {
    let currentFailure: InputFixKind = failure;
    // Simulates the rate-limited notice panel: `lastNotice` updates to
    // `otherFailure` and stays there when `failure` repeats within 30 s,
    // while `dictation_notice_get_state` resolves the requested `kind`.
    let lastNotice: {
      inputDevice: string | null;
      kind: InputFixKind;
    } = {
      inputDevice: null,
      kind: failure,
    };
    const noticeReads: unknown[] = [];
    const responds: unknown[] = [];
    mockIPC(
      (command, payload) => {
        if (command === "dictation_get_snapshot") {
          return { ...ENABLED_SNAPSHOT, failure: currentFailure };
        }
        if (command === "dictation_learned_get") {
          return { fixes: [] };
        }
        if (command === "dictation_notice_get_state") {
          noticeReads.push(payload);
          const kind = requestedNoticeKind(payload) ?? lastNotice.kind;
          return {
            fix: INPUT_FIX_BY_KIND[kind],
            inputDevice:
              lastNotice.kind === kind ? lastNotice.inputDevice : null,
            kind,
            missing: null,
          };
        }
        if (command === "dictation_notice_respond") {
          responds.push(payload);
          return null;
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

    await view.findByRole("button", { name: button() });

    // 2. Another notice arrives and becomes the last notice shown.
    currentFailure = otherFailure;
    lastNotice = {
      inputDevice: otherDevice,
      kind: otherFailure,
    };
    await act(async () => {
      await emit("dictation-changed");
    });
    await view.findByRole("button", { name: otherButton() });

    // 3. The original failure repeats within 30 s: the notice panel still
    //    holds `otherFailure`, yet the button under this failure line must
    //    match `failure` and run its own action.
    currentFailure = failure;
    await act(async () => {
      await emit("dictation-changed");
    });
    const fixButton = await view.findByRole("button", { name: button() });
    expect(view.queryByRole("button", { name: otherButton() })).toBeNull();
    expect(view.queryByText(new RegExp(otherDevice, "u"))).toBeNull();

    fireEvent.click(fixButton);
    await waitFor(() => {
      expect(responds).toEqual([{ action: "fix", kind: failure }]);
    });
    expect(noticeReads.at(-1)).toEqual({ kind: failure });
  },
);

test("choosing another microphone clears a failed test message from the previous one", async () => {
  const harness = microphoneSubscriptionHarness();
  const devices = {
    chosenMissing: null,
    defaultName: "Built-in Microphone",
    devices: [
      { id: "builtin", name: "Built-in Microphone", bluetooth: false },
      { id: "usb", name: "USB", bluetooth: false },
    ],
  };
  let chosen: string | null = "builtin";
  const view = await renderSetting(
    ENABLED_SNAPSHOT,
    (command, payload): unknown => {
      const eventResult = harness.handleEventCommand(command, payload);
      if (eventResult !== undefined) {
        return eventResult;
      }
      if (command === "dictation_get_microphones") {
        return { ...devices, chosen };
      }
      if (command === "dictation_set_microphone") {
        const nextId: unknown =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "id")
            : null;
        chosen = typeof nextId === "string" ? nextId : null;
        return { ...devices, chosen };
      }
      if (command === "dictation_test_microphone_start") {
        const testId =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "testId")
            : undefined;
        harness.dispatch("dictation-microphone-level", {
          testId,
          device: null,
          finished: true,
          levelDb: -90,
          peakDb: -90,
          status: "zeros",
        });
        harness.dispatch("dictation-microphone-test-ended", testId);
        return null;
      }
      return undefined;
    },
  );

  const mic = defaultMessages.dictation.microphone;
  fireEvent.click(await view.findByRole("button", { name: mic.test }));
  await waitFor(() => {
    expect(harness.entries.has("dictation-microphone-level")).toBe(true);
    expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
  });
  await harness.resolveSubscription("dictation-microphone-level");
  await harness.resolveSubscription("dictation-microphone-test-ended");

  await view.findByText("No sound from Built-in Microphone.");

  const options = await openSelect(view, mic.title);
  const usb = within(options).getByRole("option", { name: "USB" });
  await act(async () => {
    fireEvent.pointerDown(usb, { pointerType: "mouse" });
    fireEvent.click(usb);
  });

  await waitFor(() => {
    expect(view.queryByText(/No sound/u)).toBeNull();
  });
});

test.each(["stop", "unmount"] as const)(
  "a %s while subscribing starts no microphone test and leaves no listener",
  async (action) => {
    const harness = microphoneSubscriptionHarness();
    const testCalls: string[] = [];
    const view = await renderSetting(
      ENABLED_SNAPSHOT,
      (command, payload): unknown => {
        const eventResult = harness.handleEventCommand(command, payload);
        if (eventResult !== undefined) {
          return eventResult;
        }
        if (command === "dictation_get_microphones") {
          return {
            chosen: null,
            chosenMissing: null,
            defaultName: "USB Mic",
            devices: [],
          };
        }
        if (command.startsWith("dictation_test_microphone_")) {
          testCalls.push(command);
          return null;
        }
        return undefined;
      },
    );

    const mic = defaultMessages.dictation.microphone;
    fireEvent.click(await view.findByRole("button", { name: mic.test }));
    await waitFor(() => {
      expect(harness.entries.has("dictation-microphone-level")).toBe(true);
      expect(harness.entries.has("dictation-microphone-test-ended")).toBe(true);
    });

    const firstId = await harness.resolveSubscription(
      "dictation-microphone-level",
    );
    expect(testCalls).toEqual([]);

    if (action === "stop") {
      fireEvent.click(view.getByRole("button", { name: mic.stopTest }));
    } else {
      view.unmount();
    }
    const secondId = await harness.resolveSubscription(
      "dictation-microphone-test-ended",
    );

    await waitFor(() => {
      expect(harness.unlistened).toContainEqual({
        event: "dictation-microphone-level",
        eventId: firstId,
      });
      expect(harness.unlistened).toContainEqual({
        event: "dictation-microphone-test-ended",
        eventId: secondId,
      });
    });
    expect(testCalls).toEqual([]);
  },
);
