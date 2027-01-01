import { expect, type Page, test } from "@playwright/test";
import { panic } from "better-result";

import ar from "../../src/i18n/langs/ar.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { desktopCspViolations, enforceDesktopCsp } from "./desktop-csp";
import { docxBodyText } from "./docx-text";
import { openPopover } from "./popover";
import {
  emitTauriEvent,
  installTauriIpc,
  tauriInvocations,
  unexpectedTauriCalls,
} from "./tauri-ipc";

/** The window's native size (`transcribe_window.rs`). */
const SIZE = { width: 1120, height: 720 } as const;
const MAC_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const SCREENSHOTS = process.env["TRANSCRIBE_SCREENSHOTS"];

const MATTER = {
  id: "0198c5e2-7c1f-7a6e-9a3b-2f4d5e6f7a8b",
  name: "Spor o nájem skladu",
  reference: "SNS-2026-014",
  color: "--option-teal",
};

type Variant = {
  accountStatus?: "disconnected" | "reconnectRequired" | "connected";
  windows?: boolean;
  arabic?: boolean;
  localReady?: boolean;
  model?: {
    id: string;
    displayName: string;
    provider: string | null;
    retainsData?: boolean;
  };
  /** Snapshot reads fail until the spec lets them answer. */
  snapshotFails?: boolean;
  /** The stella AI model cannot be read. */
  modelFails?: boolean;
  /** Native code refuses the first start: the model the window showed is
   *  out of date. */
  firstStartRefused?: boolean;
  /** Native code refuses the first start once the spec releases it. */
  firstStartHeld?: boolean;
  /** The microphone does not open the first time. */
  firstLiveFails?: boolean | "lidClosed";
  /** Cleanup answers only once the spec releases it. */
  cleanupHeld?: boolean;
  /** The first cleanup request gets no answer. */
  firstCleanupFails?: boolean;
  /** A save to the matter stops mid-upload until the spec releases it. */
  saveHeld?: boolean;
  /** What did not reach the matter folder; everything did by default. */
  folderShortfall?: {
    notFiled: string[];
    audio: { outcome: string; maxBytes?: number };
  };
  /** The transcripts kept before the window first opens; none by default. */
  history?: readonly KeptTranscript[];
  /** Updates of a kept transcript land only once the spec releases them. */
  historyHeld?: boolean;
  historyFails?: boolean;
};

/** A transcript as `transcribe_history_get` returns it. */
type KeptTranscript = {
  id: string;
  createdAt: number;
  revision: number;
  expiresAt: number;
  fileName: string;
  format: string;
  durationMs: number | null;
  model: string;
  matter: { id: string; name: string } | null;
  paragraphs: readonly { startMs: number; text: string }[];
  cleaned: {
    markdown: string;
    instructions: readonly string[];
    edited: string | null;
    parts: readonly { markdown: string; cleaned: boolean }[];
  } | null;
  savedToMatter: null;
  outcome: "done" | "stopped";
  failure: null;
};

/** Where the page keeps the history, so it outlives a reload as native
 *  code's does. */
const HISTORY_STORE = "__TRANSCRIBE_HISTORY__";
/** When the window keeps a new transcript in these tests. */
const KEPT_NOW = Date.UTC(2026, 10, 14, 16, 5);

/** The page flag that keeps snapshot reads failing. */
const SNAPSHOT_FAILS = "__TRANSCRIBE_SNAPSHOT_FAILS__";
/** The page function that lets held cleanup and save requests, and every later one, answer. */
const RELEASE_CLEANUP = "__TRANSCRIBE_RELEASE_CLEANUP__";
/** Where the page keeps the bytes of the last Word document saved. */
const SAVED_DOCX = "__TRANSCRIBE_SAVED_DOCX__";

const open = async (
  page: Page,
  scheme: "light" | "dark",
  variant: Variant = {},
) => {
  await page.setViewportSize(SIZE);
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await page.addInitScript(
    (userAgent) => {
      Object.defineProperty(navigator, "userAgent", { get: () => userAgent });
    },
    variant.windows
      ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
      : MAC_USER_AGENT,
  );
  await installTauriIpc(page, {
    windowLabel: "transcribe",
    unhandled: "rejectAsUnexpected",
    arg: {
      matter: MATTER,
      variant,
      failsFlag: SNAPSHOT_FAILS,
      releaseCleanup: RELEASE_CLEANUP,
      savedDocx: SAVED_DOCX,
      historyStore: HISTORY_STORE,
      keptNow: KEPT_NOW,
    },
    handlers: (
      {
        matter,
        variant: {
          localReady = true,
          model = {
            id: "elevenlabs-direct/scribe-v3",
            displayName: "Scribe v3",
            provider: "ElevenLabs",
          },
          snapshotFails,
          modelFails,
          firstStartRefused,
          firstStartHeld,
          firstLiveFails,
          accountStatus,
          arabic,
          cleanupHeld,
          firstCleanupFails,
          saveHeld,
          folderShortfall,
          history,
          historyHeld,
          historyFails,
        },
        failsFlag,
        releaseCleanup,
        savedDocx,
        historyStore,
        keptNow,
      },
      ipc,
    ) => {
      Reflect.set(window, failsFlag, snapshotFails === true);
      // The history as native code keeps it: an update names the revision
      // the transcript is at, or it is refused.
      type Kept = Record<string, unknown> & {
        id: string;
        createdAt: number;
        revision: number;
      };
      const isKept = (value: unknown): value is Kept =>
        typeof value === "object" &&
        value !== null &&
        typeof Reflect.get(value, "id") === "string" &&
        typeof Reflect.get(value, "createdAt") === "number" &&
        typeof Reflect.get(value, "revision") === "number";
      const readKept = (): Kept[] => {
        const stored: unknown = JSON.parse(
          sessionStorage.getItem(historyStore) ?? "[]",
        );
        return Array.isArray(stored) ? stored.filter(isKept) : [];
      };
      const writeKept = (entries: readonly Kept[]) => {
        sessionStorage.setItem(historyStore, JSON.stringify(entries));
      };
      if (sessionStorage.getItem(historyStore) === null) {
        writeKept(history ?? []);
      }
      const keptFor = (id: unknown) => {
        const entry = readKept().find((kept) => kept.id === id);
        if (entry === undefined) {
          throw new Error("this transcript is no longer kept");
        }
        return entry;
      };
      const DAY_MS = 24 * 60 * 60 * 1000;
      let modelReads = 0;
      let starts = 0;
      let liveStarts = 0;
      let cleanups = 0;
      let recordingSaves = 0;
      const held: (() => void)[] = [];
      // Releasing also lets every later request answer at once: a test may
      // release before the held request has reached this stand-in.
      let released = false;
      Reflect.set(window, releaseCleanup, () => {
        released = true;
        for (const release of held.splice(0)) {
          release();
        }
      });
      return {
        account_record_use: () => null,
        desktop_report_error: () => null,
        get_desktop_appearance: () => "system",
        get_desktop_language: () => (arabic ? "ar" : "en"),
        // A window opened again starts in the language it stored.
        set_desktop_language: () => null,
        transcribe_get_snapshot: () => {
          if (Reflect.get(window, failsFlag) === true) {
            throw new Error("The snapshot is not readable yet");
          }
          return {
            available: true,
            localReady,
            cloudAccess: "available",
            destination: "cloud",
            file: null,
            running: null,
          };
        },
        transcribe_get_model: () => {
          if (modelFails === true) {
            throw new Error("The model list is not readable");
          }
          return {
            retainsData: false,
            ...model,
            ticket: (modelReads += 1),
          };
        },
        transcribe_clear_file: () => null,
        transcribe_history_list: () =>
          readKept()
            .toSorted((a, b) => b.createdAt - a.createdAt)
            .map((entry) => ({
              id: entry.id,
              createdAt: entry.createdAt,
              fileName: entry["fileName"],
              durationMs: entry["durationMs"],
              cleaned: entry["cleaned"] !== null,
              savedToMatter: null,
              expiresAt: entry.createdAt + 30 * DAY_MS,
            })),
        transcribe_history_get: ({ id }) => keptFor(id),
        transcribe_history_put: async ({ entry }) => {
          if (historyFails) {
            throw new Error("Cannot keep transcript");
          }
          if (typeof entry !== "object" || entry === null) {
            throw new Error("the window sent no transcript");
          }
          const request: Record<string, unknown> = { ...entry };
          const id = request["id"];
          if (typeof id !== "string") {
            throw new TypeError("this transcript has no valid id");
          }
          const entries = readKept();
          const stored = entries.find((kept) => kept.id === id);
          if (request["revision"] === null && stored === undefined) {
            // Each one kept a moment after the last, so the newest leads.
            const createdAt = keptNow + entries.length;
            const kept: Kept = {
              ...request,
              id,
              createdAt,
              revision: 0,
              expiresAt: createdAt + 30 * DAY_MS,
            };
            writeKept([...entries, kept]);
            return {
              status: "kept",
              kept: { id, revision: 0, expiresAt: kept["expiresAt"] },
            };
          }
          if (historyHeld === true && !released) {
            await new Promise<void>((resolve) => {
              held.push(resolve);
            });
          }
          const current = readKept().find((kept) => kept.id === id);
          // Deleted or expired since it was opened.
          if (current === undefined) {
            return { status: "gone" };
          }
          if (request["revision"] !== current.revision) {
            throw new Error("this transcript changed since it was opened");
          }
          const updated: Kept = {
            ...current,
            ...request,
            id: current.id,
            createdAt: current.createdAt,
            revision: current.revision + 1,
          };
          writeKept(
            readKept().map((kept) => (kept.id === current.id ? updated : kept)),
          );
          return {
            status: "kept",
            kept: {
              id: updated.id,
              revision: updated.revision,
              expiresAt: updated["expiresAt"],
            },
          };
        },
        transcribe_close_answer: () => null,
        transcribe_history_delete: ({ id }) => {
          writeKept(readKept().filter((kept) => kept.id !== id));
          return null;
        },
        // A stand-in for the organization's model: the part comes back
        // formatted, with an instruction for whoever files it.
        transcribe_clean_up: async ({ request }) => {
          cleanups += 1;
          if (cleanupHeld === true && !released) {
            await new Promise<void>((resolve) => {
              held.push(resolve);
            });
          }
          if (firstCleanupFails === true && cleanups === 1) {
            throw new Error("The organization model did not answer");
          }
          const transcript =
            typeof request === "object" && request !== null
              ? String(Reflect.get(request, "transcript"))
              : "";
          const [first = "", ...rest] = transcript.split("\n\n");
          return {
            instructions: ["File it in the matter."],
            markdown: [
              "## Memo to file",
              first.replace("opposing counsel", "**opposing counsel**"),
              ...rest.map((paragraph) => `- ${paragraph}`),
            ].join("\n\n"),
          };
        },
        transcribe_search_matters: () => [matter],
        transcribe_copy_text: () => null,
        transcribe_copy_rich: () => null,
        transcribe_save_recording: () => {
          recordingSaves += 1;
          if (recordingSaves === 2) {
            throw new Error("could not write");
          }
          return recordingSaves > 2;
        },
        transcribe_save_text: () => true,
        // Files the folder as native code does: progress first, then what
        // became of each document and of the recording.
        transcribe_save_to_matter_folder: async () => {
          ipc.emit("transcribe-save-progress", { stage: "preparing" });
          ipc.emit("transcribe-save-progress", { stage: "documents" });
          ipc.emit("transcribe-save-progress", {
            stage: "uploading",
            sentBytes: 1_250_000,
            totalBytes: 2_500_000,
          });
          if (saveHeld === true && !released) {
            await new Promise<void>((resolve) => {
              held.push(resolve);
            });
          }
          ipc.emit("transcribe-save-progress", { stage: "finishing" });
          return {
            folderName: "Memo to file 2026-11-14",
            files: [
              {
                kind: "transcript",
                fileName: "Memo to file 2026-11-14 transcript.docx",
              },
              ...(folderShortfall?.notFiled.includes("cleaned") === true
                ? []
                : [
                    {
                      kind: "cleaned",
                      fileName: "Memo to file 2026-11-14 cleaned up.docx",
                    },
                  ]),
            ],
            notFiled: folderShortfall?.notFiled ?? [],
            audio: folderShortfall?.audio ?? {
              outcome: "saved",
              fileName: "Memo to file 2026-11-14.m4a",
            },
          };
        },
        transcribe_save_docx: (bytes) => {
          Reflect.set(
            window,
            savedDocx,
            bytes instanceof Uint8Array ? Array.from(bytes) : null,
          );
          return true;
        },
        transcribe_choose_file: () => {
          ipc.emit("transcribe-file", {
            status: "ready",
            selection: 1,
            name: "Memo to file 2026-11-14.m4a",
            format: "M4A",
            durationMs: 42 * 60_000,
          });
          return null;
        },
        transcribe_start: async ({ request }) => {
          starts += 1;
          if (firstStartHeld === true && starts === 1) {
            await new Promise<void>((resolve) => {
              held.push(resolve);
            });
            throw new Error("choose a recording first");
          }
          if (firstStartRefused === true && starts === 1) {
            throw new Error("the stella AI model shown is out of date");
          }
          // A start names the model the window was last shown.
          const ticket =
            typeof request === "object" && request !== null
              ? Reflect.get(request, "modelTicket")
              : undefined;
          if (ticket !== modelReads) {
            throw new Error("the stella AI model shown is out of date");
          }
          return {
            job: 1,
            model: {
              id: "elevenlabs-direct/scribe-v3",
              displayName: "Scribe v3",
              provider: "ElevenLabs",
              retainsData: false,
            },
            autoCleanup: true,
          };
        },
        transcribe_start_live: async () => {
          liveStarts += 1;
          if (firstLiveFails === "lidClosed" && liveStarts === 1) {
            const rejected = Promise.withResolvers<never>();
            rejected.reject("lidClosed");
            return await rejected.promise;
          }
          if (firstLiveFails === true && liveStarts === 1) {
            throw new Error("the microphone could not be opened");
          }
          return {
            job: 1,
            model: {
              id: "elevenlabs-direct/scribe-v3",
              displayName: "Scribe v3",
              provider: "ElevenLabs",
              retainsData: false,
            },
            autoCleanup: true,
          };
        },
        account_get_display_identity: () =>
          accountStatus && accountStatus !== "connected"
            ? { status: accountStatus }
            : {
                status: "connected",
                name: "Eva Novak",
                avatar: null,
              },
        transcribe_open_settings: () => null,
        transcribe_pause: () => null,
        transcribe_resume: () => null,
        transcribe_stop: () => null,
        transcribe_teach_fix: () => null,
      };
    },
  });
  await enforceDesktopCsp(page);
  // Errors the page throws and nothing catches, such as one in an event
  // listener: the window keeps running, so only this list shows them.
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  await page.goto("/");
  return { pageErrors };
};

/**
 * Chooses MATTER in the matter picker. The only path every test takes, so the
 * picker is always settled before its option is clicked, and a choice the
 * picker did not take fails here instead of at a later step that needs it.
 */
const chooseMatter = async (page: Page) => {
  await openPopover(
    page.getByRole("button", { name: en.transcribe.matter.none }),
  );
  const matter = new RegExp(MATTER.name, "u");
  await page.getByRole("button", { name: matter }).click();
  await expect(
    page.getByRole("button", { name: matter, expanded: false }),
  ).toBeVisible();
};

const PIECES = [
  [
    0,
    0,
    "Memo to file in the warehouse lease dispute. I spoke with opposing counsel this morning about the inspection of the site at the north gate.",
  ],
  [
    1,
    38_000,
    "They accept the expert's report as to the cracks in the load-bearing wall, but not as to the cause.",
  ],
  [
    2,
    102_000,
    "They propose a joint expert. I said we would consider it if the costs are shared equally and the expert is chosen from the court's list.",
  ],
  [
    3,
    195_000,
    "Next, the settlement figure. The client's instruction remains four hundred and twenty thousand crowns, with costs.",
  ],
] as const;

for (const scheme of ["light", "dark"] as const) {
  test(`a recording is chosen, transcribed piece by piece and stopped (${scheme})`, async ({
    page,
  }) => {
    await open(page, scheme);
    const t = en.transcribe;
    await expect(page.getByText(t.drop.title)).toBeVisible();
    await expect(
      page.getByText(
        t.destination.cloudDescriptionProvider
          .replace("{model}", "Scribe v3")
          .replace("{provider}", "ElevenLabs"),
      ),
    ).toBeVisible();
    await chooseMatter(page);
    if (SCREENSHOTS) {
      await page.screenshot({ path: `${SCREENSHOTS}/choose-${scheme}.png` });
    }
    await page.getByRole("button", { name: t.drop.choose }).click();
    await expect(page.getByText("Memo to file 2026-11-14.m4a")).toBeVisible();
    for (const [index, startMs, text] of PIECES) {
      await emitTauriEvent(page, "transcribe-piece", {
        job: 1,
        index,
        startMs,
        endMs: startMs + 30_000,
        pauseBeforeMs: index === 2 ? 2000 : 300,
        text,
      });
    }
    await expect(page.getByText("1:42")).toBeVisible();
    await expect(page.getByRole("status")).toContainText("of 42 min");
    await expect(
      page.getByRole("button", { name: t.result.saveRecordingToMatter }),
    ).toBeDisabled();
    if (SCREENSHOTS) {
      await page.screenshot({ path: `${SCREENSHOTS}/result-${scheme}.png` });
    }
    await emitTauriEvent(page, "transcribe-finished", {
      outcome: "stopped",
      job: 1,
    });
    await expect(
      page.getByRole("button", { name: t.result.saveRecordingToMatter }),
    ).toBeEnabled();
    // Once transcription ends, the rest is cleaned up beside the transcript.
    await expect(
      page.getByRole("heading", { name: "Memo to file" }),
    ).toBeVisible();
    await expect(page.getByText("File it in the matter.")).toBeVisible();
    // The editor keeps the Markdown markers in the element, hidden.
    await expect(
      cleanedEditor(page)
        .getByRole("strong")
        .filter({ hasText: "opposing counsel" }),
    ).toBeVisible();
    if (SCREENSHOTS) {
      await page.screenshot({ path: `${SCREENSHOTS}/cleaned-${scheme}.png` });
    }
    expect(await unexpectedTauriCalls(page)).toEqual([]);
  });
}

test("the empty transcript explains why its copy and save menus cannot open", async ({
  page,
}) => {
  await open(page, "light");
  const t = en.transcribe;
  await page.getByRole("button", { name: t.drop.choose }).click();

  const tooltip = page.locator('[data-slot="tooltip-popup"][data-open]');
  for (const name of [t.copyMenu.label, t.result.saveAs]) {
    const triggers = page.getByRole("button", { name, exact: true });
    await expect(triggers).toHaveCount(2);
    for (const trigger of await triggers.all()) {
      await expect(trigger).toBeDisabled();
      await expect(trigger).toHaveAccessibleDescription(
        t.progress.transcribing,
      );
      await trigger.focus();
      await expect(trigger).toBeFocused();
      await trigger.hover();
      await expect(trigger).toHaveAttribute("data-popup-open");
      await expect(tooltip).toHaveText(t.progress.transcribing);

      await page.keyboard.press("ArrowDown");
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("menu")).toHaveCount(0);

      await trigger.click({ force: true });
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
  }

  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a dropped DS2 file is refused with the export note", async ({ page }) => {
  await open(page, "light");
  await expect(page.getByText(en.transcribe.drop.title)).toBeVisible();
  // The note answers such a file; it is not standing advice.
  await expect(page.getByText(en.transcribe.note)).toHaveCount(0);
  await emitTauriEvent(page, "transcribe-file", {
    status: "refused",
    selection: 2,
    name: "Interview.ds2",
    reason: "dictaphone",
  });
  await expect(page.getByRole("alert")).toHaveText(en.transcribe.note);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a window that could not load offers to try again", async ({ page }) => {
  await open(page, "light", { snapshotFails: true });
  await expect(page.getByRole("alert")).toHaveText(en.transcribe.failure.load);
  await page.evaluate((flag) => {
    Reflect.set(window, flag, false);
  }, SNAPSHOT_FAILS);
  await page.getByRole("button", { name: en.transcribe.retry }).click();
  await expect(page.getByText(en.transcribe.drop.title)).toBeVisible();
});

test("stella AI takes no file until its model is read", async ({ page }) => {
  await open(page, "light", { modelFails: true });
  await expect(page.getByRole("alert")).toHaveText(
    en.transcribe.destination.modelFailed,
  );
  await expect(
    page.getByRole("button", { name: en.transcribe.drop.choose }),
  ).toBeDisabled();
  // This computer stays available.
  await page
    .getByRole("button", { name: en.transcribe.destination.thisComputer })
    .click();
  await expect(
    page.getByRole("button", { name: en.transcribe.drop.choose }),
  ).toBeEnabled();
});

test("a stella AI file a start refused waits until the model is shown again", async ({
  page,
}) => {
  await open(page, "light", { firstStartRefused: true });
  const t = en.transcribe;
  await page.getByRole("button", { name: t.drop.choose }).click();
  const start = page.getByRole("button", { name: t.kept.start });
  await expect(
    page.getByText(
      t.kept.ready.replace("{name}", "Memo to file 2026-11-14.m4a"),
    ),
  ).toBeVisible();
  // The model is read again, and shown, before the file can start.
  await expect(
    page.getByText(
      t.destination.cloudDescriptionProvider
        .replace("{model}", "Scribe v3")
        .replace("{provider}", "ElevenLabs"),
    ),
  ).toBeVisible();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(
    page.getByRole("button", { name: t.result.saveAs }).first(),
  ).toBeVisible();
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

/** Opens the window with a file waiting for the user to start it. */
const openWithWaitingFile = async (page: Page) => {
  await open(page, "light", { firstStartRefused: true });
  await page.getByRole("button", { name: en.transcribe.drop.choose }).click();
  await expect(
    page.getByRole("button", { name: en.transcribe.kept.start }),
  ).toBeEnabled();
};

test("a live recording lets go of the file that waited to start", async ({
  page,
}) => {
  await openWithWaitingFile(page);
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "stopped",
    job: 1,
  });
  await newTranscription(page).click();
  await expect(page.getByText(en.transcribe.drop.title)).toBeVisible();
  await expect(
    page.getByRole("button", { name: en.transcribe.kept.start }),
  ).toHaveCount(0);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a refused file takes the place of the one that waited to start", async ({
  page,
}) => {
  await openWithWaitingFile(page);
  await emitTauriEvent(page, "transcribe-file", {
    status: "refused",
    selection: 2,
    name: "Interview.ds2",
    reason: "dictaphone",
  });
  await expect(page.getByRole("alert")).toHaveText(en.transcribe.note);
  await expect(
    page.getByRole("button", { name: en.transcribe.kept.start }),
  ).toHaveCount(0);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

/** Lets the requests the page holds, and every later one, answer. */
const releaseHeld = async (page: Page) => {
  await page.evaluate((name) => {
    const release: unknown = Reflect.get(window, name);
    if (typeof release === "function") {
      Reflect.apply(release, window, []);
    }
  }, RELEASE_CLEANUP);
};

/** Records live, stops and asks for a new transcription. */
const recordAndLeave = async (page: Page) => {
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "stopped",
    job: 1,
  });
  await newTranscription(page).click();
  await expect(page.getByText(en.transcribe.drop.title)).toBeVisible();
};

const callCount = async (page: Page, command: string) =>
  (await tauriInvocations(page)).filter((call) => call.command === command)
    .length;

for (const queued of [false, true]) {
  test(`a start answered after a live recording ended offers no file (${queued ? "another waited" : "none waited"})`, async ({
    page,
  }) => {
    await open(page, "light", { firstStartHeld: true });
    await page.getByRole("button", { name: en.transcribe.drop.choose }).click();
    await expect.poll(async () => callCount(page, "transcribe_start")).toBe(1);
    if (queued) {
      await emitTauriEvent(page, "transcribe-file", {
        status: "ready",
        selection: 2,
        name: "Hearing 2026-11-15.m4a",
        format: "M4A",
        durationMs: 60_000,
      });
    }
    await recordAndLeave(page);
    const reads = await callCount(page, "transcribe_get_model");
    await releaseHeld(page);
    // The model is read again once the answer has arrived.
    await expect
      .poll(async () => callCount(page, "transcribe_get_model"))
      .toBeGreaterThan(reads);
    await expect(
      page.getByRole("button", { name: en.transcribe.drop.choose }),
    ).toBeEnabled();
    await expect(
      page.getByRole("button", { name: en.transcribe.kept.start }),
    ).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await callCount(page, "transcribe_start")).toBe(1);
    expect(await unexpectedTauriCalls(page)).toEqual([]);
  });
}

test("a refusal announced late leaves the newer file on offer", async ({
  page,
}) => {
  await openWithWaitingFile(page);
  await emitTauriEvent(page, "transcribe-file", {
    status: "refused",
    selection: 0,
    name: "Interview.ds2",
    reason: "dictaphone",
  });
  await expect(page.getByText(en.transcribe.failure.start)).toBeVisible();
  await expect(page.getByText(en.transcribe.note)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: en.transcribe.kept.start }),
  ).toBeVisible();
});

test("a failed microphone is not mentioned after a later transcription", async ({
  page,
}) => {
  await open(page, "light", { firstLiveFails: true });
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("alert")).toHaveText(en.transcribe.live.failed);
  await expect(
    page.getByRole("button", { name: en.dictation.notice.chooseMicrophone }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: en.transcribe.drop.choose }).click();
  await expect.poll(async () => callCount(page, "transcribe_start")).toBe(1);
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "stopped",
    job: 1,
  });
  await newTranscription(page).click();
  await expect(page.getByText(en.transcribe.drop.title)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a closed lid offers to choose another microphone", async ({ page }) => {
  const { pageErrors } = await open(page, "light", {
    firstLiveFails: "lidClosed",
  });
  await expect(
    page.getByRole("button", { name: en.dictation.notice.chooseMicrophone }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("alert")).toHaveText(
    en.dictation.notice.lidClosedBody,
  );
  const chooseMicrophone = page.getByRole("button", {
    name: en.dictation.notice.chooseMicrophone,
  });
  await expect(chooseMicrophone).toBeVisible();
  await chooseMicrophone.click();
  await expect
    .poll(async () => lastCall(page, "transcribe_open_settings"))
    .toEqual({ target: "microphone" });
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

/** Chooses the recording, transcribes every piece and finishes. */
const transcribeAll = async (page: Page) => {
  await page.getByRole("button", { name: en.transcribe.drop.choose }).click();
  for (const [index, startMs, text] of PIECES) {
    await emitTauriEvent(page, "transcribe-piece", {
      job: 1,
      index,
      startMs,
      endMs: startMs + 30_000,
      pauseBeforeMs: 300,
      text,
    });
  }
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "done",
    job: 1,
    durationMs: 225_000,
  });
};

const cleanedPane = (page: Page) =>
  page.getByRole("region", { name: en.transcribe.cleaned.title, exact: true });

const cleanedEditor = (page: Page) =>
  page.getByRole("region", { name: en.transcribe.cleaned.editorLabel });

/** The arguments of the last call of `command`, once the window made one:
 *  the window can show a step's outcome before the call behind it lands. */
const lastCall = async (page: Page, command: string) => {
  const latest = async () =>
    (await tauriInvocations(page)).findLast(
      (invocation) => invocation.command === command,
    );
  await expect
    .poll(async () => (await latest()) !== undefined, {
      message: `The window never called ${command}`,
    })
    .toBe(true);
  const call = await latest();
  if (call === undefined) {
    panic(`The window never called ${command}`);
  }
  return call.args;
};

const requestOf = (args: Record<string, unknown>): Record<string, unknown> => {
  const request = args["request"];
  if (typeof request !== "object" || request === null) {
    panic("The call carries no request");
  }
  return Object.fromEntries(Object.entries(request));
};

/** Saves the cleaned-up text through one Save as entry. */
const saveCleanedAs = async (page: Page, entry: string) => {
  await cleanedPane(page)
    .getByRole("button", { name: en.transcribe.result.saveAs })
    .click();
  await page.getByRole("menuitem", { name: entry }).click();
};

/** How long a Word save may take. The first save in a window loads the Word
 *  writer, which the dev server transforms on first request: 1.1–2.8 s on one
 *  idle local worker, past the default 5 s with four workers on a CI runner.
 *  Later saves take under 0.2 s. */
const DOCX_SAVE_TIMEOUT_MS = 15_000;

/** The body text of the Word document saved last, which it then forgets. */
const savedDocxText = async (page: Page) => {
  await expect
    .poll(
      async () =>
        page.evaluate(
          (global) => Array.isArray(Reflect.get(window, global)),
          SAVED_DOCX,
        ),
      { timeout: DOCX_SAVE_TIMEOUT_MS },
    )
    .toBe(true);
  const bytes = await page.evaluate((global): unknown => {
    const saved: unknown = Reflect.get(window, global);
    Reflect.set(window, global, null);
    return saved;
  }, SAVED_DOCX);
  if (!Array.isArray(bytes)) {
    panic("No Word document was saved");
  }
  return docxBodyText(Uint8Array.from(bytes.map(Number)));
};

/** Places the caret at the end of the line that holds `text` and types. */
const typeAfter = async (page: Page, text: string, typed: string) => {
  await cleanedEditor(page).getByText(text, { exact: false }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(typed);
};

const EDIT = "Payment is due within 30 days.";

test("the cleaned-up text opens for editing once cleanup is done, and every copy and save takes the edits", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light");
  const t = en.transcribe;
  await transcribeAll(page);
  const editor = cleanedEditor(page);
  await expect(editor.getByText("with costs", { exact: false })).toBeVisible();
  // The dictation's instructions stay outside the text that can be edited.
  await expect(
    cleanedPane(page).getByText("File it in the matter."),
  ).toBeVisible();
  await expect(editor.getByText("File it in the matter.")).toHaveCount(0);
  const discard = cleanedPane(page).getByRole("button", {
    name: t.cleaned.discardEdits,
  });
  await expect(discard).toHaveCount(0);

  await typeAfter(page, "with costs", ` ${EDIT}`);
  await expect(editor).toContainText(EDIT);
  await expect(discard).toBeVisible();

  // Copy, with formatting and as plain text.
  await cleanedPane(page)
    .getByRole("button", { name: t.result.copy, exact: true })
    .click();
  const rich = await lastCall(page, "transcribe_copy_rich");
  expect(String(rich["text"])).toContain(EDIT);
  expect(String(rich["html"])).toContain(EDIT);
  expect(String(rich["text"])).toContain("File it in the matter.");
  await cleanedPane(page)
    .getByRole("button", { name: t.copyMenu.label })
    .click();
  await page.getByRole("menuitemradio", { name: t.copyMenu.plain }).click();
  await cleanedPane(page)
    .getByRole("button", { name: t.result.copy, exact: true })
    .click();
  expect(
    String((await lastCall(page, "transcribe_copy_text"))["text"]),
  ).toContain(EDIT);

  // Every Save as entry.
  await saveCleanedAs(page, t.cleaned.saveMarkdown);
  const markdown = requestOf(await lastCall(page, "transcribe_save_text"));
  expect(markdown["format"]).toBe("markdown");
  expect(String(markdown["text"])).toContain(EDIT);
  await saveCleanedAs(page, t.cleaned.saveText);
  const text = requestOf(await lastCall(page, "transcribe_save_text"));
  expect(text["format"]).toBe("text");
  expect(String(text["text"])).toContain(EDIT);
  await saveCleanedAs(page, t.matterFolder.saveDocx);
  expect(await savedDocxText(page)).toContain(EDIT);

  // Discarding brings the AI text back, and copies and saves follow it.
  await discard.click();
  await expect(discard).toHaveCount(0);
  await expect(editor).not.toContainText(EDIT);
  await saveCleanedAs(page, t.cleaned.saveMarkdown);
  const restored = String(
    requestOf(await lastCall(page, "transcribe_save_text"))["text"],
  );
  expect(restored).toContain("with costs.");
  expect(restored).not.toContain(EDIT);
  await saveCleanedAs(page, t.matterFolder.saveDocx);
  expect(await savedDocxText(page)).not.toContain(EDIT);

  expect(pageErrors).toEqual([]);
  expect(await desktopCspViolations(page)).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("the cleaned-up text stays read-only while a part is being cleaned up", async ({
  page,
}, info) => {
  await open(page, "light", { cleanupHeld: true });
  const t = en.transcribe;
  await chooseMatter(page);
  await transcribeAll(page);
  const status = cleanedPane(page).locator("[data-cleanup-status]");
  await expect(status).toHaveText(t.cleaned.running);
  await expect(page.locator("[data-cleanup-pending]")).toBeVisible();
  await expect(
    page.locator("[data-recording-header]").filter({ hasText: MATTER.name }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: t.result.saveRecordingToMatter }),
  ).toBeInViewport({ ratio: 1 });
  await info.attach("matter", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await expect(cleanedEditor(page)).toHaveCount(0);
  await releaseHeld(page);
  await expect(cleanedEditor(page)).toBeVisible();
  await expect(status).toHaveText("");
  expect(await desktopCspViolations(page)).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a part cleanup missed can be tried again until the first edit", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", {
    firstCleanupFails: true,
  });
  const t = en.transcribe;
  await transcribeAll(page);
  const editor = cleanedEditor(page);
  const retry = cleanedPane(page).getByRole("button", { name: t.retry });
  await expect(editor).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(cleanedPane(page).getByText(t.cleaned.partFailed)).toBeVisible();

  // The part is in the editor as transcribed; an edit hides Try again.
  await typeAfter(page, "with costs", ` ${EDIT}`);
  await expect(retry).toHaveCount(0);

  // Without edits, Try again is back and replaces the part.
  await cleanedPane(page)
    .getByRole("button", { name: t.cleaned.discardEdits })
    .click();
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(
    editor.getByRole("heading", { name: "Memo to file" }),
  ).toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(await desktopCspViolations(page)).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("the edited text's heading and its discard button keep apart", async ({
  page,
}) => {
  const t = en.transcribe;
  await open(page, "light");
  await transcribeAll(page);
  await typeAfter(page, "with costs", ` ${EDIT}`);
  const discard = cleanedPane(page).getByRole("button", {
    name: t.cleaned.discardEdits,
  });
  await expect(discard).toBeVisible();
  const heading = cleanedPane(page).getByRole("heading", {
    name: t.cleaned.title,
    exact: true,
  });
  const [text, button] = await Promise.all([
    heading.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().right;
    }),
    discard.evaluate((element) => element.getBoundingClientRect().left),
  ]);
  expect(text).toBeLessThanOrEqual(button);
});

test("the shipped CSP is in force while the editor runs", async ({ page }) => {
  await open(page, "light");
  await transcribeAll(page);
  await expect(cleanedEditor(page)).toBeVisible();
  expect(await desktopCspViolations(page)).toEqual([]);
  // The policy is applied, not only read: a remote image is refused.
  await page.evaluate(() => {
    const image = document.createElement("img");
    image.src = "https://example.com/pixel.png";
    document.body.append(image);
  });
  await expect
    .poll(async () => desktopCspViolations(page))
    .toEqual(["img-src https://example.com/pixel.png"]);
});

/** Chooses the matter, then transcribes the recording into it. */
const transcribeIntoMatter = async (page: Page) => {
  await chooseMatter(page);
  await transcribeAll(page);
};

const saveToMatterButton = (page: Page) =>
  page.getByRole("button", {
    name: en.transcribe.result.saveRecordingToMatter,
  });

const statusRow = (page: Page) => page.getByRole("status");

test("Save to matter files the transcript and the edited text as one folder, showing its progress", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { saveHeld: true });
  const t = en.transcribe;
  await transcribeIntoMatter(page);
  await typeAfter(page, "with costs", ` ${EDIT}`);
  await saveToMatterButton(page).click();

  // The upload's progress shows in the status row while it runs.
  await expect(statusRow(page)).toHaveText(
    t.matterFolder.uploading.replace("{percent, number}", "50"),
  );
  const request = requestOf(
    await lastCall(page, "transcribe_save_to_matter_folder"),
  );
  expect(request["matterId"]).toBe(MATTER.id);
  expect(request["title"]).toBe("Memo to file 2026-11-14");
  expect(request["transcriptName"]).toBe(
    t.result.documentTitle.replace("{title}", "Memo to file 2026-11-14"),
  );
  expect(request["cleanedName"]).toBe(
    t.matterFolder.cleanedTitle.replace("{title}", "Memo to file 2026-11-14"),
  );
  // The pieces as the transcript pane shows them: close pieces share a
  // paragraph.
  expect(request["paragraphs"]).toEqual([
    { startMs: 0, text: `${PIECES[0][2]} ${PIECES[1][2]}` },
    { startMs: PIECES[2][1], text: PIECES[2][2] },
    { startMs: PIECES[3][1], text: PIECES[3][2] },
  ]);
  // The cleaned-up document is the text as edited, with the instructions
  // apart.
  expect(request["cleaned"]).toEqual({
    markdown: expect.stringContaining(EDIT),
    instructions: ["File it in the matter."],
  });

  await releaseHeld(page);
  await expect(statusRow(page)).toHaveText(
    t.matterFolder.saved
      .replace("{matter}", () => MATTER.name)
      .replace("{folder}", "Memo to file 2026-11-14"),
  );
  await expect(saveToMatterButton(page)).toBeDisabled();
  expect(pageErrors).toEqual([]);
  expect(await desktopCspViolations(page)).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("Save to matter without edits files the AI text", async ({ page }) => {
  await open(page, "light");
  await transcribeIntoMatter(page);
  await expect(cleanedEditor(page)).toBeVisible();
  await saveToMatterButton(page).click();
  await expect(statusRow(page)).toContainText(MATTER.name);
  const cleaned = requestOf(
    await lastCall(page, "transcribe_save_to_matter_folder"),
  )["cleaned"];
  expect(cleaned).toEqual({
    markdown: expect.stringContaining("## Memo to file"),
    instructions: ["File it in the matter."],
  });
  expect(JSON.stringify(cleaned)).not.toContain(EDIT);
});

for (const { name, shortfall, said } of [
  {
    name: "a recording too large for the matter",
    shortfall: { notFiled: [], audio: { outcome: "tooLarge", maxBytes: 2e9 } },
    said: [en.transcribe.matterFolder.audioTooLarge.replace("{size}", "2 GB")],
  },
  {
    name: "a recording no longer open",
    shortfall: { notFiled: [], audio: { outcome: "missing" } },
    said: [en.transcribe.matterFolder.audioMissing],
  },
  {
    name: "a recording that failed and cleaned-up text the matter did not take",
    shortfall: { notFiled: ["cleaned"], audio: { outcome: "failed" } },
    said: [
      en.transcribe.matterFolder.cleanedNotFiled,
      en.transcribe.matterFolder.audioFailed,
    ],
  },
]) {
  test(`a saved folder says plainly what it lacks: ${name}`, async ({
    page,
  }) => {
    await open(page, "light", { folderShortfall: shortfall });
    await transcribeIntoMatter(page);
    await expect(cleanedEditor(page)).toBeVisible();
    await saveToMatterButton(page).click();
    const saved = en.transcribe.matterFolder.saved
      .replace("{matter}", () => MATTER.name)
      .replace("{folder}", "Memo to file 2026-11-14");
    await expect(statusRow(page)).toHaveText([saved, ...said].join(""));
    expect(await unexpectedTauriCalls(page)).toEqual([]);
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const KEPT_AT = Date.UTC(2026, 10, 12, 9, 30);

/** Two transcripts kept on earlier days: one cleaned up, one stopped before
 *  cleanup ran. */
const KEPT = [
  {
    id: "0198d1a4-5b2e-7c3f-8a1d-6e5f4a3b2c1d",
    createdAt: KEPT_AT,
    revision: 0,
    expiresAt: KEPT_AT + 30 * DAY_MS,
    fileName: "Porada s klientem 2026-11-12.m4a",
    format: "M4A",
    durationMs: 18 * 60_000,
    model: "Scribe v3",
    matter: null,
    paragraphs: [
      {
        startMs: 0,
        text: "The client accepts the settlement figure, with costs.",
      },
    ],
    cleaned: {
      markdown:
        "## Settlement\n\nThe client accepts the settlement figure, with costs.",
      instructions: [],
      edited: null,
      parts: [
        {
          markdown:
            "## Settlement\n\nThe client accepts the settlement figure, with costs.",
          cleaned: true,
        },
      ],
    },
    savedToMatter: null,
    outcome: "done",
    failure: null,
  },
  {
    id: "0198d0f2-9a7b-7e6d-b5c4-3a2b1c0d9e8f",
    createdAt: KEPT_AT - 2 * DAY_MS,
    revision: 3,
    expiresAt: KEPT_AT + 28 * DAY_MS,
    fileName: "Jednání o smíru 2026-11-10.wav",
    format: "WAV",
    durationMs: 7 * 60_000,
    model: "thisComputer",
    matter: null,
    paragraphs: [
      {
        startMs: 0,
        text: "Hearing adjourned until the expert report is filed.",
      },
    ],
    cleaned: null,
    savedToMatter: null,
    outcome: "stopped",
    failure: null,
  },
] as const satisfies readonly KeptTranscript[];

const sidebar = (page: Page) =>
  page.getByRole("navigation", { name: en.transcribe.history.title });

/** The row of a kept transcript, by its title. */
const historyRow = (page: Page, title: string) =>
  sidebar(page).getByRole("button", { name: new RegExp(title, "u") });

const newTranscription = (page: Page) =>
  sidebar(page).getByRole("button", { name: en.transcribe.history.new });

test("the list says how to start while nothing is kept", async ({ page }) => {
  const { pageErrors } = await open(page, "light");
  await expect(sidebar(page)).toContainText(en.transcribe.history.empty);
  await expect(newTranscription(page)).toHaveAttribute("aria-current", "page");
  if (SCREENSHOTS) {
    await page.screenshot({ path: `${SCREENSHOTS}/history-empty.png` });
  }
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a transcription shows in the list while it runs, is kept as it ends and again once cleaned up", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { cleanupHeld: true });
  const t = en.transcribe;
  await page.getByRole("button", { name: t.drop.choose }).click();
  const running = sidebar(page).getByRole("button", {
    name: new RegExp(t.progress.transcribing, "u"),
  });
  await expect(running).toHaveAttribute("aria-current", "page");
  // A new transcription waits for this one.
  await expect(newTranscription(page)).toBeDisabled();
  await transcribeRest(page);
  // Kept as soon as it ends, while cleanup still runs: moving on now
  // loses nothing.
  const kept = historyRow(page, "Memo to file 2026-11-14");
  await expect(kept).toHaveAttribute("aria-current", "page");
  await expect(cleanedEditor(page)).toHaveCount(0);
  const put = requestOf({
    request: (await lastCall(page, "transcribe_history_put"))["entry"],
  });
  expect(put["fileName"]).toBe("Memo to file 2026-11-14.m4a");
  expect(put["outcome"]).toBe("done");
  expect(put["cleaned"]).toBeNull();

  await releaseHeld(page);
  await expect(cleanedEditor(page)).toBeVisible();
  await expect(newTranscription(page)).toBeEnabled();
  // A new transcription shows once every change is kept; the cleaned-up
  // text is there after a reload.
  await newTranscription(page).click();
  await expect(page.getByText(t.drop.title)).toBeVisible();
  await page.reload();
  await kept.click();
  await expect(
    cleanedEditor(page).getByRole("heading", { name: "Memo to file" }),
  ).toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

/** Transcribes every piece of the recording already started, and ends it. */
const transcribeRest = async (page: Page) => {
  for (const [index, startMs, text] of PIECES) {
    await emitTauriEvent(page, "transcribe-piece", {
      job: 1,
      index,
      startMs,
      endMs: startMs + 30_000,
      pauseBeforeMs: 300,
      text,
    });
  }
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "done",
    job: 1,
    durationMs: 225_000,
  });
};

test("a past transcript opens from the list, takes edits and shows them after a reload", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { history: KEPT });
  const t = en.transcribe;
  const settlement = historyRow(page, "Porada s klientem");
  await expect(settlement).toBeVisible();
  if (SCREENSHOTS) {
    await page.screenshot({ path: `${SCREENSHOTS}/history-list.png` });
  }
  await settlement.click();
  await expect(settlement).toHaveAttribute("aria-current", "page");
  const editor = cleanedEditor(page);
  await expect(
    editor.getByRole("heading", { name: "Settlement" }),
  ).toBeVisible();
  await typeAfter(page, "with costs", ` ${EDIT}`);
  await expect(editor).toContainText(EDIT);
  if (SCREENSHOTS) {
    await page.screenshot({ path: `${SCREENSHOTS}/history-opened.png` });
  }
  // Switching keeps the edit first; the start view shows once it is kept.
  await newTranscription(page).click();
  await expect(page.getByText(t.drop.title)).toBeVisible();
  // The edit is kept on the transcript opened, the AI text beside it.
  expect(
    (await lastCall(page, "transcribe_history_put"))["entry"],
  ).toMatchObject({
    id: KEPT[0].id,
    cleaned: {
      markdown: KEPT[0].cleaned.markdown,
      edited: expect.stringContaining(EDIT),
    },
  });

  await page.reload();
  await settlement.click();
  await expect(cleanedEditor(page)).toContainText(EDIT);
  await expect(
    cleanedPane(page).getByRole("button", { name: t.cleaned.discardEdits }),
  ).toBeVisible();
  // Copy takes the edit, as it does for a new transcript.
  await cleanedPane(page)
    .getByRole("button", { name: t.result.copy, exact: true })
    .click();
  expect(
    String((await lastCall(page, "transcribe_copy_rich"))["text"]),
  ).toContain(EDIT);

  // A transcript kept without cleanup says so, and its text still opens.
  await historyRow(page, "Jednání o smíru").click();
  await expect(cleanedPane(page)).toContainText(t.history.notCleaned);
  await expect(
    page.getByText("Hearing adjourned until the expert report is filed."),
  ).toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(await desktopCspViolations(page)).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("an edit to a transcript no longer kept is never shown as kept, and stays until the speaker lets it go", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { history: KEPT });
  const t = en.transcribe;
  await historyRow(page, "Porada s klientem").click();
  const editor = cleanedEditor(page);
  await expect(
    editor.getByRole("heading", { name: "Settlement" }),
  ).toBeVisible();
  // Retention deletes it while it is open.
  await page.evaluate(
    ([store, id]) => {
      const stored: unknown = JSON.parse(sessionStorage.getItem(store) ?? "[]");
      sessionStorage.setItem(
        store,
        JSON.stringify(
          Array.isArray(stored)
            ? stored.filter((kept) => Reflect.get(kept, "id") !== id)
            : [],
        ),
      );
    },
    [HISTORY_STORE, KEPT[0].id] as const,
  );
  await typeAfter(page, "with costs", ` ${EDIT}`);
  await expect(page.getByRole("alert")).toHaveText(t.history.gone);

  // Moving on asks first, offering no Try again that could not keep it.
  await newTranscription(page).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(t.history.goneDescription);
  await expect(dialog.getByRole("button")).toHaveText([
    t.history.discardChanges,
    en.clipboard.keepEditing,
  ]);
  await expect(
    dialog.getByRole("button", { name: en.clipboard.keepEditing }),
  ).toBeFocused();
  await expect(dialog.getByRole("button", { name: t.retry })).toHaveCount(0);
  await dialog.getByRole("button", { name: en.clipboard.keepEditing }).click();
  await expect(dialog).toHaveCount(0);
  // The edit is still there to copy.
  await expect(editor).toContainText(EDIT);

  await newTranscription(page).click();
  await dialog.getByRole("button", { name: t.history.discardChanges }).click();
  await expect(page.getByText(t.drop.title)).toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

/** What the window answered native code's asks before closing. */
const closeAnswers = async (page: Page) =>
  (await tauriInvocations(page))
    .filter((call) => call.command === "transcribe_close_answer")
    .map((call) => call.args["answer"]);

test("an edit made just before the window closes is written first, and is there when it opens again", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", {
    history: KEPT,
    historyHeld: true,
  });
  await historyRow(page, "Porada s klientem").click();
  const editor = cleanedEditor(page);
  await expect(
    editor.getByRole("heading", { name: "Settlement" }),
  ).toBeVisible();
  await typeAfter(page, "with costs", ` ${EDIT}`);
  await expect
    .poll(async () =>
      (await tauriInvocations(page)).some(
        (call) => call.command === "transcribe_history_put",
      ),
    )
    .toBe(true);
  // The window is closed while the edit is still on its way.
  await emitTauriEvent(page, "transcribe-close-requested");
  await expect.poll(async () => closeAnswers(page)).toEqual(["writing"]);
  await releaseHeld(page);
  // It closes once the edit is written.
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "close"]);
  expect(
    (await lastCall(page, "transcribe_history_put"))["entry"],
  ).toMatchObject({
    id: KEPT[0].id,
    cleaned: { edited: expect.stringContaining(EDIT) },
  });

  // Opened again, the edit is there.
  await page.reload();
  await historyRow(page, "Porada s klientem").click();
  await expect(cleanedEditor(page)).toContainText(EDIT);
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a window still open after it let a close go answers the next ask again", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { history: KEPT });
  await historyRow(page, "Porada s klientem").click();
  await expect(
    cleanedEditor(page).getByRole("heading", { name: "Settlement" }),
  ).toBeVisible();
  // An update that did not install leaves the window open.
  await emitTauriEvent(page, "transcribe-close-requested");
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "close"]);
  await emitTauriEvent(page, "transcribe-close-requested");
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "close", "writing", "close"]);
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a close with an edit that cannot be kept asks first, and closes only when told to", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { history: KEPT });
  const t = en.transcribe;
  await historyRow(page, "Porada s klientem").click();
  const editor = cleanedEditor(page);
  await expect(
    editor.getByRole("heading", { name: "Settlement" }),
  ).toBeVisible();
  // The transcript is deleted elsewhere, so the edit cannot be kept.
  await page.evaluate(
    ([store, id]) => {
      const stored: unknown = JSON.parse(sessionStorage.getItem(store) ?? "[]");
      sessionStorage.setItem(
        store,
        JSON.stringify(
          Array.isArray(stored)
            ? stored.filter((kept) => Reflect.get(kept, "id") !== id)
            : [],
        ),
      );
    },
    [HISTORY_STORE, KEPT[0].id] as const,
  );
  await typeAfter(page, "with costs", ` ${EDIT}`);
  await expect(page.getByRole("alert")).toHaveText(t.history.gone);

  await emitTauriEvent(page, "transcribe-close-requested");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(t.history.closeTitle);
  const keepEditing = dialog.getByRole("button", {
    name: en.clipboard.keepEditing,
  });
  await expect(keepEditing).toBeFocused();
  await keepEditing.click();
  await expect(dialog).toHaveCount(0);
  await expect(editor).toContainText(EDIT);
  expect(await closeAnswers(page)).toEqual(["writing", "stay"]);

  await emitTauriEvent(page, "transcribe-close-requested");
  await dialog.getByRole("button", { name: t.history.closeAnyway }).click();
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "stay", "writing", "close"]);
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("a transcript is deleted from the list once the delete is confirmed", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { history: KEPT });
  const t = en.transcribe;
  const settlement = historyRow(page, "Porada s klientem");
  await settlement.click();
  await expect(cleanedEditor(page)).toBeVisible();
  const openDelete = async () => {
    await sidebar(page)
      .getByRole("button", { name: t.history.actions })
      .first()
      .click();
    await page.getByRole("menuitem", { name: t.history.delete }).click();
  };
  await openDelete();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(
    t.history.deleteDescription.replace(
      "{name}",
      "Porada s klientem 2026-11-12",
    ),
  );
  // Cancelling keeps it.
  await dialog.getByRole("button", { name: t.history.cancel }).click();
  await expect(dialog).toHaveCount(0);
  await expect(settlement).toBeVisible();

  await openDelete();
  await dialog.getByRole("button", { name: t.history.delete }).click();
  await expect(settlement).toHaveCount(0);
  // The open transcript went with it.
  await expect(page.getByText(t.drop.title)).toBeVisible();
  expect((await lastCall(page, "transcribe_history_delete"))["id"]).toBe(
    KEPT[0].id,
  );
  await page.reload();
  await expect(historyRow(page, "Jednání o smíru")).toBeVisible();
  await expect(settlement).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("deleting a past transcript goes back to the open session", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", { history: KEPT });
  const t = en.transcribe;
  await transcribeAll(page);
  const session = historyRow(page, "Memo to file");
  await expect(session).toHaveAttribute("aria-current", "page");

  const settlement = historyRow(page, "Porada s klientem");
  await settlement.click();
  await expect(settlement).toHaveAttribute("aria-current", "page");
  await sidebar(page)
    .getByRole("listitem")
    .filter({ hasText: "Porada s klientem" })
    .getByRole("button", { name: t.history.actions })
    .click();
  await page.getByRole("menuitem", { name: t.history.delete }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: t.history.delete })
    .click();
  await expect(settlement).toHaveCount(0);

  await expect(session).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("heading", { name: "Memo to file" }),
  ).toBeVisible();
  await expect(page.getByText(t.drop.title)).toHaveCount(0);
  // The user ends the session, not the delete.
  const clears = await callCount(page, "transcribe_clear_file");
  await newTranscription(page).click();
  await expect(page.getByText(t.drop.title)).toBeVisible();
  await expect
    .poll(async () => callCount(page, "transcribe_clear_file"))
    .toBe(clears + 1);
  // The start view takes a file again.
  await page.getByRole("button", { name: t.drop.choose }).click();
  await expect.poll(async () => callCount(page, "transcribe_start")).toBe(2);
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("live microphone recording supports pause, resume, finish, and saves with audio", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light");
  const t = en.transcribe;
  await chooseMatter(page);
  await page.getByRole("button", { name: t.drop.record }).click();

  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-live-level", -18);
  await emitTauriEvent(page, "transcribe-piece", {
    job: 1,
    index: 0,
    startMs: 0,
    endMs: 12_000,
    pauseBeforeMs: 0,
    text: "Memo to file. I spoke with opposing counsel about the revised schedule.",
  });
  await expect(
    page.getByText("I spoke with opposing counsel about the revised schedule."),
  ).toBeVisible();

  await page.getByRole("button", { name: en.activity.pause }).click();
  await expect(page.getByRole("status")).toContainText(en.activity.paused);
  expect((await lastCall(page, "transcribe_pause"))["job"]).toBe(1);

  await page.getByRole("button", { name: en.activity.resume }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  expect((await lastCall(page, "transcribe_resume"))["job"]).toBe(1);

  await page.getByRole("button", { name: t.live.finish }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.finishing,
  );
  expect((await lastCall(page, "transcribe_stop"))["job"]).toBe(1);

  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "done",
    job: 1,
    durationMs: 12_000,
  });
  await expect(
    page.getByRole("heading", { name: "Memo to file" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: t.result.saveRecordingToMatter })
    .click();
  await expect(page.getByRole("status")).toContainText(
    "Memo to file 2026-11-14",
  );
  expect(
    await lastCall(page, "transcribe_save_to_matter_folder"),
  ).toMatchObject({
    request: { includeAudio: true },
  });
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("tray live-dictation request auto-starts live recording in an open window", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light");
  await expect(
    page.getByRole("button", { name: en.transcribe.drop.record }),
  ).toBeVisible();
  await emitTauriEvent(page, "transcribe-live-requested", null);
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  expect(await lastCall(page, "transcribe_start_live")).toBeTruthy();
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("sidebar footer shows the signed-in user and opens settings", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light");
  const footer = page.locator("[data-slot=sidebar-footer]");
  const accountButton = footer.locator("button[data-sidebar-account]");
  await expect(accountButton).toContainText("Eva Novak");
  await expect(accountButton).toContainText(en.settings.accountLinked);
  // The footer is the account alone; appearance is chosen on General.
  await expect(footer.getByRole("button")).toHaveCount(1);

  await accountButton.click();
  expect(await lastCall(page, "transcribe_open_settings")).toEqual({
    target: "general",
  });
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("editing a misspelled word in the cleaned-up editor suggests saving a learned fix", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light", {
    history: [
      {
        ...KEPT[0],
        cleaned: {
          ...KEPT[0].cleaned,
          markdown: "The client accepts the settlement.",
          parts: [
            { markdown: "The client accepts the settlement.", cleaned: true },
          ],
        },
      },
    ],
  });
  await historyRow(page, "Porada s klientem").click();
  const editor = cleanedEditor(page);
  const line = editor.getByText("the settlement.", { exact: false });
  await expect(line).toBeVisible();

  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("ant.");

  const saveFix = cleanedPane(page).getByRole("button", {
    name: en.dictation.fixPanel.save,
  });
  await expect(saveFix).toBeVisible();
  await expect(cleanedPane(page)).toContainText("settlement");
  await saveFix.click();
  await expect(saveFix).toHaveCount(0);
  expect(await lastCall(page, "transcribe_teach_fix")).toMatchObject({
    from: "settlement",
    to: "settlemant",
  });
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("switching cleanup style in the Cleaned up pane re-runs cleanup with the selected style", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light");
  await transcribeAll(page);
  await expect(cleanedEditor(page)).toBeVisible();

  await cleanedPane(page)
    .getByRole("button", { name: en.dictation.cleanupStyle.title })
    .click();
  await page
    .getByRole("menuitemradio", { name: en.dictation.cleanupStyle.notes.title })
    .click();
  await expect(cleanedEditor(page)).toBeVisible();
  expect(requestOf(await lastCall(page, "transcribe_clean_up"))).toMatchObject({
    style: "notes",
  });
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

for (const provider of ["ElevenLabs", null]) {
  test(`a recording provider that keeps audio shows only the warning (${provider ?? "model name"})`, async ({
    page,
  }) => {
    await open(page, "light", {
      model: {
        id: "elevenlabs-direct/scribe-v3",
        displayName: "Scribe v3",
        provider,
        retainsData: true,
      },
    });
    const warning = page.getByRole("alert");
    const name = provider ?? "Scribe v3";
    const summary = en.dictation.destination.retentionSummary.replace(
      "{provider}",
      () => name,
    );
    const trigger = warning.getByRole("button", { name: summary });
    await expect(trigger).toBeVisible();
    await trigger.press("Enter");
    await expect(
      page.getByText(
        en.transcribe.destination.retainsData.replaceAll(
          "{provider}",
          () => name,
        ),
      ),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText(/stella does not store/u)).toHaveCount(0);
    await page
      .getByRole("button", { name: en.transcribe.destination.thisComputer })
      .click();
    await expect(warning).toHaveCount(0);
    await expect(
      page.getByText(en.transcribe.destination.localDescription),
    ).toBeVisible();
  });
}

test("a routed model names its maker when local transcription needs a download", async ({
  page,
}) => {
  await open(page, "light", {
    model: {
      id: "openai/whisper-large-v3-turbo",
      displayName: "Whisper Large V3 Turbo",
      provider: "OpenAI",
    },
    localReady: false,
  });
  const t = en.transcribe.destination;
  const note = page.getByText(
    "With stella AI, stella sends your audio to a transcription service that uses Whisper Large V3 Turbo by OpenAI. stella does not store your audio.",
    { exact: true },
  );
  await expect(note).toBeVisible();
  await expect(page.getByText(t.localMissing, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: t.thisComputer }).click();
  await expect(note).toBeVisible();
  await expect(page.getByText(t.localMissing, { exact: true })).toBeVisible();
});

test("without a company name the cloud model is described only when selected", async ({
  page,
}) => {
  await open(page, "light", {
    localReady: false,
    model: {
      id: "elevenlabs-direct/scribe-v3",
      displayName: "Scribe v3",
      provider: null,
    },
  });
  const t = en.transcribe.destination;
  const note = page.getByText(
    t.cloudDescriptionModel.replace("{model}", "Scribe v3"),
  );
  await expect(note).toBeVisible();
  await page.getByRole("button", { name: t.thisComputer }).click();
  await expect(note).toHaveCount(0);
  await expect(
    page.getByRole("paragraph").filter({ hasText: t.localMissingCloud }),
  ).toBeVisible();
});

for (const windows of [true, false]) {
  for (const accountStatus of [
    "disconnected",
    "connected",
    "reconnectRequired",
  ] as const) {
    const platform = windows ? "windows" : "mac";

    test(`live transcript bars meet on ${platform} while ${accountStatus}`, async ({
      page,
    }, info) => {
      const arabic = windows;
      const messages = arabic ? ar : en;
      await open(page, accountStatus === "connected" ? "light" : "dark", {
        windows,
        accountStatus,
        historyFails: accountStatus === "reconnectRequired",
        arabic,
        cleanupHeld: true,
      });
      await page
        .getByRole("button", {
          name: messages.transcribe.drop.record,
          exact: true,
        })
        .click();
      await expect(page.locator("[data-recording-footer]")).toContainText(
        messages.dictation.preview.listening,
      );
      await emitTauriEvent(page, "transcribe-piece", {
        job: 1,
        index: 0,
        startMs: 0,
        endMs: 12_000,
        pauseBeforeMs: 0,
        text: "Memo to file. I spoke with opposing counsel about the revised schedule.",
      });
      const button = page.locator("[data-sidebar-account]");
      if (accountStatus === "reconnectRequired") {
        await expect(button).toContainText(messages.settings.reconnectNeeded);
        await expect(button).toContainText(messages.settings.reconnect);
      } else if (accountStatus === "disconnected") {
        await expect(button).toContainText(messages.settings.notConnected);
        await expect(button).toContainText(messages.agentSubscriptions.signIn);
      } else {
        await expect(button).toHaveAccessibleName(
          new RegExp(messages.settings.accountLinked, "u"),
        );

        await expect(
          button.locator("[data-slot=sidebar-account-status]"),
        ).toHaveCSS("position", "absolute");
      }
      await expect(page.locator("[data-cleanup-status]")).toHaveText(
        messages.transcribe.cleaned.waiting,
      );
      await expect(page.locator("[data-cleanup-pending]")).toHaveCount(0);
      const dims = await page.evaluate(async () => {
        await document.fonts.ready;
        const measure = (selector: string) =>
          Array.from(document.querySelectorAll(selector), (node) => {
            const { top, height } = node.getBoundingClientRect();
            return { top, height, mid: top + height / 2 };
          }).filter((box) => box.height > 0);
        return {
          header: measure("[data-recording-header]"),
          pane: measure("[data-pane-header]"),
          footer: measure("[data-slot=sidebar-footer],[data-recording-footer]"),
          centres: measure(
            "[data-sidebar-account],[data-recording-footer] > span:first-child",
          ),
        };
      });
      expect(dims.header).toHaveLength(2);
      expect(dims.pane).toHaveLength(3);
      expect(dims.footer).toHaveLength(2);
      for (const boxes of [dims.header, dims.pane, dims.footer]) {
        for (const box of boxes) {
          expect(box).toEqual(boxes.at(0));
        }
      }
      expect(dims.centres).toHaveLength(2);
      const middles = dims.centres.map((box) => box.mid);
      expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(
        1,
      );
      await info.attach("aligned", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await page.setViewportSize({ width: 760, height: 520 });
      const insets = await page
        .locator("section [data-pane-header], [data-cleanup-status]")
        .evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node).paddingInlineStart),
        );
      expect(insets).toHaveLength(3);
      expect(new Set(insets).size).toBe(1);
      await emitTauriEvent(page, "transcribe-finished", {
        job: 1,
        outcome: "failed",
        failure: "local",
      });
      const footer = page.locator("[data-recording-footer]");
      const error = footer
        .getByRole("alert")
        .filter({ hasText: messages.transcribe.failure.thisComputer });
      if (accountStatus === "reconnectRequired") {
        await expect(
          footer.getByText(messages.transcribe.history.keepFailed),
        ).toBeInViewport({ ratio: 1 });
      }
      const overflow = await page
        .locator("[data-pane-header]")
        .evaluateAll(
          (headers) =>
            headers.some((node) => node.scrollWidth > node.clientWidth + 1) ||
            document.documentElement.scrollWidth > window.innerWidth,
        );
      expect(overflow).toBe(false);
      await expect(error).toContainText(
        messages.transcribe.failure.thisComputer,
      );
      await expect(error).toBeInViewport({ ratio: 1 });
      await expect(button).toBeInViewport({ ratio: 1 });
      const footers = await page
        .locator("[data-slot=sidebar-footer],[data-recording-footer]")
        .evaluateAll((nodes) =>
          nodes.map((node) => {
            const { top, height } = node.getBoundingClientRect();
            return {
              top,
              height,
              overflow:
                node.scrollWidth > node.clientWidth + 1 ||
                node.scrollHeight > node.clientHeight + 1,
            };
          }),
        );
      expect(footers).toHaveLength(2);
      expect(footers.at(0)).toEqual(footers.at(1));
      expect(footers.at(0)?.overflow).toBe(false);
      await info.attach("failure", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      expect(await unexpectedTauriCalls(page)).toEqual([]);
    });
  }
}

test("blank live speech offers a manual save and asks before closing", async ({
  page,
}) => {
  await open(page, "light");
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "done",
    job: 1,
    durationMs: 5000,
    recording: true,
  });
  const button = page.getByRole("button", {
    name: en.transcribe.result.saveRecording,
    exact: true,
  });
  await expect(button).toBeVisible();
  await emitTauriEvent(page, "transcribe-close-requested");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(en.transcribe.result.recordingUnsaved);
  await dialog
    .getByRole("button", { name: en.transcribe.history.cancel })
    .click();
  await expect(dialog).toHaveCount(0);
  expect(await callCount(page, "transcribe_save_recording")).toBe(0);
  await button.click();
  expect(await lastCall(page, "transcribe_save_recording")).toEqual({ job: 1 });
});

test("silence ends a live recording without a save or delete question", async ({
  page,
}) => {
  await open(page, "light");
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "done",
    job: 1,
    durationMs: 5000,
    recording: false,
  });
  await expect(
    page
      .getByRole("region", { name: en.transcribe.result.transcriptTitle })
      .getByRole("paragraph")
      .filter({ hasText: en.transcribe.result.noSpeech }),
  ).toBeVisible();
  await newTranscription(page).click();
  await expect(
    page.getByRole("button", { name: en.transcribe.drop.record }),
  ).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(await callCount(page, "transcribe_save_recording")).toBe(0);
});

test("a failed live transcription offers its recording once and keeps it through cancellation and a write error", async ({
  page,
}) => {
  const { pageErrors } = await open(page, "light");
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "failed",
    job: 1,
    failure: "cloud",
    recording: true,
  });
  const button = page.getByRole("button", {
    name: en.transcribe.result.saveRecording,
    exact: true,
  });
  expect(await lastCall(page, "transcribe_save_recording")).toEqual({ job: 1 });
  await expect(page.getByRole("status")).toHaveText(
    en.transcribe.failure.recording,
  );
  await expect(
    page.getByText(en.transcribe.result.transcriptTitle, { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText(en.transcribe.result.recordingSaveFailed),
  ).toHaveCount(0);
  await expect(button).toBeEnabled();
  expect(await callCount(page, "transcribe_save_recording")).toBe(1);
  const clearsAtStart = await callCount(page, "transcribe_clear_file");
  const dialog = page.getByRole("alertdialog");
  await newTranscription(page).click();
  await expect(dialog).toContainText(en.transcribe.result.recordingDelete);
  await dialog
    .getByRole("button", { name: en.transcribe.history.cancel })
    .click();
  await expect(dialog).toHaveCount(0);
  await emitTauriEvent(page, "transcribe-close-requested");
  await expect(dialog).toContainText(en.transcribe.result.recordingUnsaved);
  await dialog
    .getByRole("button", { name: en.transcribe.history.cancel })
    .click();
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "confirming", "stay"]);
  expect(await callCount(page, "transcribe_clear_file")).toBe(clearsAtStart);
  await button.click();
  await expect(
    page.getByText(en.transcribe.result.recordingSaveFailed),
  ).toBeVisible();
  await button.click();
  await expect(button).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText(
    en.transcribe.result.recordingSaved,
  );
  await emitTauriEvent(page, "transcribe-close-requested");
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "confirming", "stay", "writing", "close"]);
  await newTranscription(page).click();
  await expect(
    page.getByRole("button", { name: en.transcribe.drop.record }),
  ).toBeVisible();
  expect(await callCount(page, "transcribe_save_recording")).toBe(3);
  expect(await callCount(page, "transcribe_save_to_matter_folder")).toBe(0);
  expect(pageErrors).toEqual([]);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("an unsaved recording needs an explicit Delete to close", async ({
  page,
}) => {
  await open(page, "light");
  await page.getByRole("button", { name: en.transcribe.drop.record }).click();
  await expect(page.getByRole("status")).toContainText(
    en.dictation.preview.listening,
  );
  await emitTauriEvent(page, "transcribe-finished", {
    outcome: "failed",
    job: 1,
    failure: "local",
    recording: true,
  });
  await lastCall(page, "transcribe_save_recording");
  await emitTauriEvent(page, "transcribe-live-requested");
  const dialog = page.getByRole("alertdialog");
  await dialog
    .getByRole("button", { name: en.transcribe.history.cancel })
    .click();
  await expect(dialog).toHaveCount(0);
  expect(await callCount(page, "transcribe_start_live")).toBe(1);
  await emitTauriEvent(page, "transcribe-close-requested");
  await dialog
    .getByRole("button", { name: en.transcribe.history.delete, exact: true })
    .click();
  await expect
    .poll(async () => closeAnswers(page))
    .toEqual(["writing", "confirming", "close"]);
});

for (const arabic of [false, true]) {
  test(`long transcript titles stay inside the sidebar across new, past, and session states (${arabic ? "ar" : "en"})`, async ({
    page,
  }) => {
    const longFile =
      "Weekly planning call with the whole project team, second part, morning session.m4a";
    const history: KeptTranscript[] = [
      {
        id: "kept-long",
        createdAt: KEPT_NOW - 60_000,
        revision: 1,
        expiresAt: KEPT_NOW + 30 * 24 * 60 * 60 * 1000,
        fileName: longFile,
        format: "m4a",
        durationMs: 360_000,
        model: "elevenlabs-direct/scribe-v3",
        matter: null,
        paragraphs: [{ startMs: 0, text: "Opening remarks." }],
        cleaned: null,
        savedToMatter: null,
        outcome: "done",
        failure: null,
      },
    ];
    await open(page, "dark", { arabic, history });
    const aside = page.locator("aside");
    const longRow = aside.locator("bdi", { hasText: "Weekly planning call" });
    await expect(longRow).toBeVisible();

    const checkBounds = async (label: string) => {
      const overflow = await aside.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const outside: string[] = [];
        for (const el of node.querySelectorAll<HTMLElement>("*")) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) {
            continue;
          }
          if (
            rect.left < bounds.left - 0.5 ||
            rect.right > bounds.right + 0.5
          ) {
            outside.push(
              `${el.tagName.toLowerCase()}[${Math.round(rect.left)}..${Math.round(rect.right)} vs ${Math.round(bounds.left)}..${Math.round(bounds.right)}]`,
            );
          }
        }
        return outside;
      });
      expect(overflow, label).toEqual([]);
      const truncated = await longRow.evaluate((el) => ({
        overflows: el.scrollWidth > el.clientWidth,
        ellipsis: getComputedStyle(el).textOverflow === "ellipsis",
      }));
      expect(truncated, label).toEqual({ overflows: true, ellipsis: true });
    };

    // "new" state
    await checkBounds("new");

    // "past" state
    await longRow.click();
    await expect(page.getByText("Opening remarks.")).toBeVisible();
    await checkBounds("past");

    // "session" state
    await aside
      .getByRole("button", {
        name: arabic ? ar.transcribe.history.new : en.transcribe.history.new,
        exact: true,
      })
      .click();
    await page
      .getByRole("button", {
        name: arabic ? ar.transcribe.drop.record : en.transcribe.drop.record,
        exact: true,
      })
      .click();
    await expect(page.getByRole("status")).toContainText(
      arabic ? ar.dictation.preview.listening : en.dictation.preview.listening,
    );
    await checkBounds("session");
  });
}
