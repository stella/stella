import { panic } from "better-result";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

/** Read while the tests run, so they can be listed on any computer. */
export const environment = (name: string) =>
  process.env[name] ?? panic(`${name} is not set.`);

export type Box = { height: number; left: number; top: number; width: number };

export type AppWindow = Box & {
  className: string;
  /** Where its content starts, below the title bar. */
  client: { left: number; top: number };
  dpi: number;
  foreground: boolean;
  /** Nothing lies over it. */
  shown: boolean;
  title: string;
};

export type NativeElement = Box & {
  className: string;
  enabled: boolean;
  id: string;
  name: string;
  type: string;
};

/** The app's own native menu. `entries` holds an empty text for a separator,
 *  and is null when the menu behind the open window no longer exists. */
export type AppMenu = Box & { entries: string[] | null };

type Answers = {
  accountServer: { certificate: string; key: string };
  appMenu: { menu: AppMenu | null };
  allWindows: { windows: (Box & { process: string | null; title: string })[] };
  clear: object;
  click: object;
  closeBrowser: object;
  colorMode: object;
  forgetAccount: object;
  keys: object;
  /** Every change of the menu from the click on, `after` in milliseconds. */
  openAppMenu: { states: { after: number; menu: AppMenu | null }[] };
  picture: object;
  pictureScreen: object;
  processes: { count: number };
  screen: { height: number; width: number; work: Box };
  shellButtons: { buttons: NativeElement[] };
  start: object;
  stop: object;
  /** `at` is the computer's own clock, in milliseconds; `front` is the window
   *  that gets the keys a person presses, whichever app has it. */
  windows: {
    at: number;
    front: {
      className: string;
      process: string | null;
      title: string;
      visible: boolean;
    };
    windows: AppWindow[];
  };
};

type Reply<Op extends keyof Answers> =
  { ok: true; value: Answers[Op] } | { error: string; ok: false };

const startHelper = () => {
  const shell = spawn(
    "pwsh",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      path.join(import.meta.dirname, "desktop.ps1"),
    ],
    { stdio: ["pipe", "pipe", "inherit"], windowsHide: true },
  );
  const failed = Promise.withResolvers<never>();
  shell.once("error", failed.reject);
  const lines = createInterface({ input: shell.stdout })[
    Symbol.asyncIterator
  ]();
  const nextLine = async () => {
    const line = await Promise.race([lines.next(), failed.promise]);
    return line.done === true
      ? panic("The Windows helper ended early.")
      : line.value;
  };
  return { nextLine, ready: nextLine(), stdin: shell.stdin };
};

/** The computer the app runs on, through `desktop.ps1`: one request at a
 *  time, each answered by one line. The helper starts with the first
 *  request, so listing the tests starts nothing. */
export const openWindowsDesktop = () => {
  let helper: ReturnType<typeof startHelper> | null = null;
  let last: Promise<unknown> = Promise.resolve();
  const ask = async <Op extends keyof Answers>(
    op: Op,
    details: Record<string, unknown> = {},
  ): Promise<Answers[Op]> => {
    helper ??= startHelper();
    const { nextLine, ready, stdin } = helper;
    const answered = last.then(async () => {
      await ready;
      stdin.write(`${JSON.stringify({ op, ...details })}\n`);
      // The other half of this protocol is `desktop.ps1`.
      const reply: Reply<Op> = JSON.parse(await nextLine());
      return reply.ok ? reply.value : panic(`${op}: ${reply.error}`);
    });
    // swallow-ok: this request's caller gets the failure; the next one only waits
    last = answered.catch(() => undefined);
    return await answered;
  };
  return {
    ask,
    close: () => {
      helper?.stdin.end();
    },
  };
};
