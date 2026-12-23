import { chromium, expect, test as base } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { panic } from "better-result";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";

export type DesktopAppOptions = {
  /** The built app, as a person installs it. */
  executable: string;
  /** What the app and the other programs inherit from this computer. */
  environment: NodeJS.ProcessEnv;
};

const DEBUG_PORT = 9333;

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
        timeout: 30_000,
        windowsHide: true,
      },
    );
  }

  copy(text: string) {
    this.#powershell("Set-Clipboard -Value $env:CLIP_TEXT", {
      CLIP_TEXT: text,
    });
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

const clipsTimeline = (page: Page) =>
  page.getByRole("application", { name: "Clipboard timeline" });

type RunningApp = { process: ChildProcess; browser: Browser | undefined };

class DesktopApp {
  readonly #options: DesktopAppOptions;
  #running: RunningApp | undefined;

  constructor(options: DesktopAppOptions) {
    this.#options = options;
  }

  /**
   * Starts the app and returns its Clips window. The app has no hook for
   * tests: Microsoft's web view itself listens when this process asks it to.
   */
  async start(): Promise<Page> {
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
    }).toPass({ timeout: 60_000 });
    if (browser === undefined) {
      panic("The app's windows could not be reached");
    }
    const contexts = browser.contexts();
    this.#running = { process: child, browser };
    let clips: Page | undefined;
    await expect(async () => {
      for (const page of contexts.flatMap((context) => context.pages())) {
        if ((await clipsTimeline(page).count()) === 1) {
          clips = page;
        }
      }
      expect(clips).toBeDefined();
    }).toPass({ timeout: 60_000 });
    if (clips === undefined) {
      panic("The Clips window did not open");
    }
    return clips;
  }

  /** Ends the app at once, as a crash or a power cut does. */
  async kill() {
    const running = this.#running;
    this.#running = undefined;
    if (running === undefined) {
      return;
    }
    const { pid } = running.process;
    if (pid !== undefined && running.process.exitCode === null) {
      const exited = new Promise((resolve) => {
        running.process.once("exit", resolve);
      });
      execFileSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)]);
      await exited;
    }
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
      try {
        computer.photographScreen(screen);
        await testInfo.attach("screen", {
          path: screen,
          contentType: "image/png",
        });
      } finally {
        await app.kill();
      }
    }
  },
});
