import type { TestInfo } from "@playwright/test";
import { Result } from "better-result";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MOBILE_ROOT = path.resolve(import.meta.dirname, "../../../mobile");
const DRIVER = path.join(MOBILE_ROOT, "node_modules/.bin/agent-device");
const APP_ID = "app.stll.mobile.dev";
const SESSION = "mobile-journey";
const API_PORT = "tcp:3001";
const COMMAND_TIMEOUT_MS = 90_000;
const VISIBLE_TIMEOUT_MS = 30_000;
/** The first screen waits for Metro to build the whole bundle. */
const FIRST_SCREEN_TIMEOUT_MS = 240_000;
/** Enough of the device log to hold a crash of the app. */
const DEVICE_LOG_LINES = "3000";

const METRO_URL = encodeURIComponent("http://localhost:8081");
const LAUNCH_URL = `exp+stella://expo-development-client/?url=${METRO_URL}&disableOnboarding=1`;

const output = async (file: string, args: readonly string[]) => {
  const { stdout } = await run(file, [...args], {
    cwd: MOBILE_ROOT,
    maxBuffer: 16 * 1024 * 1024,
    timeout: FIRST_SCREEN_TIMEOUT_MS + COMMAND_TIMEOUT_MS,
  });
  return stdout;
};

/** The stella app on the one running Android emulator, used as a person does. */
export const androidApp = (serial: string) => {
  const adb = async (...args: readonly string[]) =>
    await output("adb", ["-s", serial, ...args]);
  const drive = async (...args: readonly string[]) =>
    await output(DRIVER, [...args, "--session", SESSION]);

  const see = async (selector: string, timeoutMs = VISIBLE_TIMEOUT_MS) => {
    await drive("wait", selector, String(timeoutMs));
  };
  const launch = async () => {
    await adb("shell", "am", "force-stop", APP_ID);
    await drive(
      "open",
      APP_ID,
      LAUNCH_URL,
      "--platform",
      "android",
      "--serial",
      serial,
      "--no-snapshot",
    );
  };

  const seeText = async (text: string) => {
    await drive("wait", "text", text, String(VISIBLE_TIMEOUT_MS));
  };

  return {
    /** Starts the app from nothing and waits for one of its screens. */
    start: async (firstScreen: string) => {
      await launch();
      await see(firstScreen, FIRST_SCREEN_TIMEOUT_MS);
    },
    see,
    seeText,
    gone: async (selector: string) => {
      await drive("wait", "absent", selector, String(VISIBLE_TIMEOUT_MS));
    },
    press: async (selector: string) => {
      await see(selector);
      await drive("press", selector, "--settle");
    },
    /** Presses the one element that shows `text` among other texts. */
    pressText: async (text: string) => {
      await seeText(text);
      await drive("find", "text", text, "click");
    },
    fill: async (selector: string, text: string) => {
      await see(selector);
      await drive("fill", selector, text);
    },
    /**
     * Takes the phone off every network. The server is on the same machine
     * and reached through a forwarded port, which flight mode leaves open.
     */
    goOffline: async () => {
      await adb("shell", "cmd", "connectivity", "airplane-mode", "enable");
      await adb("reverse", "--remove", API_PORT);
    },
    goOnline: async () => {
      await adb("reverse", API_PORT, API_PORT);
      await adb("shell", "cmd", "connectivity", "airplane-mode", "disable");
    },
    /** What the phone showed last, and what it logged. */
    keepEvidence: async (testInfo: TestInfo) => {
      const kept = await Promise.all([
        Result.tryPromise(
          async () =>
            await drive("screenshot", testInfo.outputPath("phone.png")),
        ),
        Result.tryPromise(async () => {
          await writeFile(
            testInfo.outputPath("phone-screen.txt"),
            await drive("snapshot"),
          );
        }),
        Result.tryPromise(async () => {
          await writeFile(
            testInfo.outputPath("phone.log"),
            await adb("logcat", "-d", "-t", DEVICE_LOG_LINES),
          );
        }),
      ]);
      // A phone that no longer answers must not hide why the journey failed.
      for (const result of kept) {
        if (result.isErr()) {
          testInfo.annotations.push({
            type: "phone evidence",
            description: String(result.error.cause),
          });
        }
      }
    },
  };
};
