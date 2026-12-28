import { chromium, expect, test as base } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { panic, Result } from "better-result";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type DesktopAppOptions = {
  /** The built app, as a person installs it. */
  executable: string;
  /** What the app and the other programs inherit from this computer. */
  environment: NodeJS.ProcessEnv;
};

// desktop-journey.yml names the same port in the machine's web view policy.
const DEBUG_PORT = 9333;
const DATA_FOLDER = "legal.stella.desktop";
const LOG_FILE = "logs/desktop.log";

/**
 * Copies, and when Windows refuses says who has the clipboard open and who
 * owns it, never what it holds. A program may open it without a window, as
 * stella does; "in use" with "no window" means exactly that.
 */
/** Far more than a clipboard text or a list of windows. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

const COPY_SCRIPT = String.raw`
Add-Type -Namespace Clip -Name User32 -MemberDefinition '
[DllImport("user32.dll")] public static extern IntPtr GetOpenClipboardWindow();
[DllImport("user32.dll")] public static extern IntPtr GetClipboardOwner();
[DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr window);
[DllImport("user32.dll")] public static extern bool CloseClipboard();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
'
function Get-Program([IntPtr]$window) {
  if ($window -eq [IntPtr]::Zero) { return 'no window' }
  [uint32]$id = 0
  [void][Clip.User32]::GetWindowThreadProcessId($window, [ref]$id)
  (Get-Process -Id $id -ErrorAction SilentlyContinue).ProcessName
}
try {
  Set-Clipboard -Value $env:CLIP_TEXT -ErrorAction Stop
} catch {
  $opener = [Clip.User32]::GetOpenClipboardWindow()
  $free = [Clip.User32]::OpenClipboard([IntPtr]::Zero)
  if ($free) { [void][Clip.User32]::CloseClipboard() }
  $state = if ($free) { 'free again' } else { 'in use' }
  $owner = Get-Program ([Clip.User32]::GetClipboardOwner())
  $code = '0x{0:X8}' -f $_.Exception.HResult
  [Console]::Error.WriteLine("Copy refused with $code. Clipboard: $state, opened by $(Get-Program $opener), owned by $owner.")
  throw
}
`;

/** One line for each window a program has on the screen: its title. */
const SHOWN_WINDOWS_SCRIPT = String.raw`
Add-Type -TypeDefinition '
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Shown {
  delegate bool Visit(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr state);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  public static string[] Titles(int program) {
    List<string> titles = new List<string>();
    EnumWindows(delegate(IntPtr window, IntPtr state) {
      uint process;
      GetWindowThreadProcessId(window, out process);
      StringBuilder text = new StringBuilder(256);
      if (process == program && IsWindowVisible(window) && GetWindowText(window, text, text.Capacity) > 0) {
        titles.Add(text.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return titles.ToArray();
  }
}
'
Get-Process -Name $env:PROGRAM -ErrorAction SilentlyContinue | ForEach-Object { [Shown]::Titles($_.Id) }
`;

/** This computer outside the app: its clipboard, keyboard and screen. */
class Computer {
  readonly #environment: NodeJS.ProcessEnv;

  constructor(environment: NodeJS.ProcessEnv) {
    this.#environment = environment;
  }

  /**
   * Runs a script in another program, Windows PowerShell. Values travel in the
   * environment, never in the script's text.
   */
  #powershell(script: string, values: Record<string, string> = {}) {
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "utf-8",
        env: { ...this.#environment, ...values },
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: 30_000,
        windowsHide: true,
      },
    );
  }

  copy(text: string) {
    this.#powershell(COPY_SCRIPT, { CLIP_TEXT: text });
  }

  clipboard() {
    return this.#powershell("Get-Clipboard -Raw").trimEnd();
  }

  /** Presses the shortcut as a keyboard does, whatever app is in front. */
  pressClipsShortcut() {
    this.#powershell(
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^+v')",
    );
  }

  /** The titles of the windows a program has on the screen now. */
  shownWindows(program: string) {
    return this.#powershell(SHOWN_WINDOWS_SCRIPT, { PROGRAM: program })
      .split(/\r?\n/u)
      .filter((title) => title !== "");
  }

  photographScreen(file: string) {
    this.#powershell(
      [
        "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
        "$area = [System.Windows.Forms.SystemInformation]::VirtualScreen",
        "$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height",
        "$canvas = [System.Drawing.Graphics]::FromImage($image)",
        "$canvas.CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)",
        "$image.Save($env:SCREEN_FILE)",
      ].join("; "),
      { SCREEN_FILE: file },
    );
  }
}

/**
 * What the app itself calls a window: `CLIPBOARD_WINDOW_LABEL` and
 * `ONBOARDING_WINDOW_LABEL`. The texts and titles in them change.
 */
const WINDOW_LABEL = {
  clips: "clipboard",
  settings: "main",
  setup: "onboarding",
} as const;

type WindowLabel = (typeof WINDOW_LABEL)[keyof typeof WINDOW_LABEL];

/** The label the page starts with; undefined while it still loads. */
const labelOf = async (page: Page) =>
  await page
    .evaluate("globalThis.__TAURI_INTERNALS__?.metadata?.currentWindow?.label")
    // swallow-ok: a page still loading has no label yet; the caller asks again
    .catch(() => undefined);

const describePage = async (page: Page) =>
  `${String(await labelOf(page))} ${page.url()} "${await page.title()}" ${await page
    .locator("body")
    .ariaSnapshot({ timeout: 5000 })
    .catch(String)}`;

export type StoredFile = { file: string; content: Buffer };

type RunningApp = { process: ChildProcess; browser: Browser | undefined };

/** Signal 0 asks for a process without ending it. */
const existsProcess = (pid: number) =>
  Result.isOk(Result.try(() => process.kill(pid, 0)));

class DesktopApp {
  readonly #options: DesktopAppOptions;
  #running: RunningApp | undefined;

  constructor(options: DesktopAppOptions) {
    this.#options = options;
  }

  /**
   * Starts the app and connects to its windows. The app has no hook for
   * tests: Microsoft's web view itself listens when this process asks it to.
   * In an app that runs as administrator the web view ignores the variable and
   * reads only the machine's policy, which the workflow sets.
   */
  async start() {
    const child = spawn(path.resolve(this.#options.executable), [], {
      env: {
        ...this.#options.environment,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${String(DEBUG_PORT)}`,
      },
      stdio: "ignore",
    });
    this.#running = { process: child, browser: undefined };
    const connect = async () =>
      await chromium.connectOverCDP(`http://127.0.0.1:${String(DEBUG_PORT)}`);
    let browser: Browser | undefined;
    await expect(async () => {
      browser = await connect();
    })
      .toPass({ timeout: 60_000 })
      .catch((error: unknown) =>
        panic(
          `No web view listened on port ${String(DEBUG_PORT)}. ${this.#describe(child)}`,
          error,
        ),
      );
    if (browser === undefined) {
      panic("The app's windows could not be reached");
    }
    this.#running = { process: child, browser };
  }

  /** The window the app gave this label, once it has loaded. */
  async #window(label: WindowLabel): Promise<Page> {
    const { browser, process: child } =
      this.#running ?? panic("The app is not running");
    const pages = () =>
      browser?.contexts().flatMap((context) => context.pages()) ?? [];
    let found: Page | undefined;
    await expect(async () => {
      for (const page of pages()) {
        if ((await labelOf(page)) === label) {
          found = page;
        }
      }
      expect(found).toBeDefined();
    })
      .toPass({ timeout: 60_000 })
      .catch(async (error: unknown) => {
        const seen = await Promise.all(pages().map(describePage));
        return panic(
          `The ${label} window was not among the ${String(seen.length)} windows:\n${seen.join("\n")}\n${this.#describe(child)}`,
          error,
        );
      });
    return found ?? panic(`The ${label} window did not open`);
  }

  async clips() {
    return await this.#window(WINDOW_LABEL.clips);
  }

  async settings() {
    return await this.#window(WINDOW_LABEL.settings);
  }

  async setup() {
    return await this.#window(WINDOW_LABEL.setup);
  }

  #folder(variable: "APPDATA" | "LOCALAPPDATA") {
    return path.join(
      this.#options.environment[variable] ?? panic(`${variable} is not set`),
      DATA_FOLDER,
    );
  }

  /**
   * Every file the app and its web view keep for this person. The app must
   * have ended: while it runs, some are locked, and Windows lets go of them
   * a moment after the last process is gone.
   */
  async storedFiles(): Promise<readonly StoredFile[]> {
    expect(this.#running, "the app has ended").toBeUndefined();
    let files: readonly StoredFile[] = [];
    await expect(() => {
      files = this.#readStoredFiles();
    }).toPass({ timeout: 30_000 });
    return files;
  }

  #readStoredFiles(): readonly StoredFile[] {
    return [this.#folder("APPDATA"), this.#folder("LOCALAPPDATA")]
      .filter((folder) => existsSync(folder))
      .flatMap((folder) =>
        readdirSync(folder, { recursive: true, withFileTypes: true }),
      )
      .filter((entry) => entry.isFile())
      .map(({ name, parentPath }) => {
        const file = path.join(parentPath, name);
        return { file, content: readFileSync(file) };
      });
  }

  /** Whether the app still runs, and what it wrote about itself. */
  #describe({ exitCode, pid, signalCode }: ChildProcess) {
    const state =
      exitCode === null && signalCode === null
        ? `The app still runs as process ${String(pid)}.`
        : `The app ended with ${String(exitCode ?? signalCode)}.`;
    const log = path.join(this.#folder("APPDATA"), LOG_FILE);
    return existsSync(log)
      ? `${state} Its log:\n${readFileSync(log, "utf-8")}`
      : `${state} It wrote no log.`;
  }

  /** Ends the app at once, as a crash or a power cut does. */
  async kill() {
    const running = this.#running;
    if (running === undefined) {
      return;
    }
    const { pid } = running.process;
    const hasEnded = () =>
      running.process.exitCode !== null || running.process.signalCode !== null;
    if (pid !== undefined && !hasEnded()) {
      const exited = new Promise((resolve) => {
        running.process.once("exit", resolve);
      });
      const killed = Result.try(() =>
        execFileSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)], {
          maxBuffer: MAX_OUTPUT_BYTES,
        }),
      );
      // It may have ended by itself in between; then there is nothing to end.
      if (Result.isError(killed) && existsProcess(pid)) {
        panic("The app could not be ended", killed.error);
      }
      await exited;
    }
    // Only now: a failed end leaves the app to the next attempt.
    this.#running = undefined;
    await running.browser?.close();
  }
}

type DesktopFixtures = { app: DesktopApp; computer: Computer };

export const test = base.extend<DesktopAppOptions & DesktopFixtures>({
  executable: ["", { option: true }],
  environment: [{}, { option: true }],
  computer: async ({ environment }, provide) => {
    await provide(new Computer(environment));
  },
  app: async ({ computer, environment, executable }, provide, testInfo) => {
    expect(
      executable,
      "STELLA_DESKTOP_EXECUTABLE names the built app",
    ).not.toBe("");
    const app = new DesktopApp({ environment, executable });
    try {
      await provide(app);
    } finally {
      const screen = testInfo.outputPath("screen.png");
      const photographed = Result.try(() => computer.photographScreen(screen));
      // A missing photograph must not stand in for the failure it was to show.
      await testInfo.attach(
        "screen",
        Result.isOk(photographed)
          ? { path: screen, contentType: "image/png" }
          : { body: photographed.error.message, contentType: "text/plain" },
      );
      await app.kill();
    }
  },
});
