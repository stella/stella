import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const PORT = 4444;
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

export const OUT = process.env.OUT_DIR ?? "out";
mkdirSync(OUT, { recursive: true });

export const wait = async (ms) =>
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const say = (line) => {
  const text = `${new Date().toISOString().slice(11, 23)} ${line}`;
  console.log(text);
  appendFileSync(`${OUT}/log.txt`, `${text}\n`);
};

/** The whole screen, with windows that belong to no page. */
export const screen = async (name) => {
  await run("screencapture", ["-x", `${OUT}/${name}.png`], { timeout: 10_000 });
};

/** Runs AppleScript; the answer says why when the system refuses it. */
export const script = async (source) => {
  try {
    const { stdout } = await run("osascript", ["-e", source], {
      timeout: 60_000,
    });
    return { ok: true, text: stdout.trim() };
  } catch (error) {
    return { ok: false, text: String(error.stderr || error).trim() };
  }
};

const events = (body) =>
  `tell application "System Events" to tell process "Safari"\n${body}\nend tell`;

export const pressEscape = async () =>
  await script(`tell application "System Events" to key code 53`);

export const windowsOfSafari = async () =>
  await script(
    events(
      `set found to ""\nrepeat with w in windows\nset found to found & (name of w) & " / " & (subrole of w) & " / sheets " & (count of sheets of w) & linefeed\nend repeat\nreturn found`,
    ),
  );

/** Every text of the open print window, where its page count is written. */
export const textsOfPrintWindow = async () =>
  await script(
    events(
      `set found to ""\nrepeat with w in windows\nrepeat with s in sheets of w\nrepeat with e in entire contents of s\ntry\nset found to found & (role of e) & ": " & (value of e as text) & linefeed\nend try\nend repeat\nend repeat\nend repeat\nreturn found`,
    ),
  );

/** Whether a text stands in the page of the window in front, as read aloud. */
export const pageHolds = async (text) => {
  const answer = await script(
    `with timeout of 50 seconds\n${events(
      `repeat with e in entire contents of window 1\ntry\nif (value of e as text) contains "${text}" then return "found"\nend try\ntry\nif (name of e as text) contains "${text}" then return "found"\nend try\nend repeat\nreturn "missing"`,
    )}\nend timeout`,
  );
  say(`page holds "${text}": ${JSON.stringify(answer)}`);
  return answer.ok && answer.text === "found";
};

/** How busy Safari's page processes are, and the main thread's calls if shown. */
export const pagesAtWork = async (label) => {
  const { stdout } = await run("ps", ["-Ao", "pid=,pcpu=,time=,comm="]);
  const pages = stdout
    .split("\n")
    .filter((row) => /com\.apple\.WebKit\.(?:WebContent|GPU)/u.test(row));
  for (const row of pages) {
    const [pid, load, time, name] = row.trim().split(/\s+/u);
    say(
      `${label}: ${name.split(".").at(-1)} ${pid} at ${load} %, used ${time}`,
    );
    try {
      const sampled = await run("sample", [pid, "2", "-mayDie"], {
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const calls = sampled.stdout.split("\n");
      const main = calls.findIndex((call) => call.includes("main-thread"));
      for (const call of calls.slice(Math.max(main, 0), main + 60)) {
        say(call.split("[0x")[0].trimEnd().slice(0, 170));
      }
    } catch (error) {
      say(
        `no calls shown: ${String(error.stderr || error.message).slice(0, 160)}`,
      );
    }
  }
};

/** A key of the system, pressed in the window in front. */
export const pressKey = async (key, modifiers = "") =>
  await script(events(`set frontmost to true\nkeystroke "${key}"${modifiers}`));

/** A click of the mouse at a place on the screen. */
export const clickAt = async (x, y) =>
  await script(events(`set frontmost to true\nclick at {${x}, ${y}}`));

export const resizeWindow = async (width, height) =>
  await script(
    events(
      `set position of window 1 to {60, 60}\nset size of window 1 to {${width}, ${height}}\nreturn size of window 1`,
    ),
  );

export const openPlainSafari = async (url) => {
  await run("open", ["-a", "Safari", url], { timeout: 30_000 });
};

export const quitPlainSafari = async () =>
  await script(`tell application "Safari" to quit`);

const call = async (method, path, body, timeout = 30_000) => {
  const answer = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
  });
  const { value } = await answer.json();
  if (!answer.ok) {
    throw new Error(`${method} ${path}: ${value?.error} ${value?.message}`);
  }
  return value;
};

export const openSafari = async () => {
  const driver = spawn("safaridriver", ["-p", String(PORT)], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await call("GET", "/status", undefined, 1000);
      break;
    } catch {
      await wait(250);
    }
  }
  const { sessionId, capabilities } = await call(
    "POST",
    "/session",
    {
      capabilities: {
        alwaysMatch: { browserName: "safari", pageLoadStrategy: "none" },
      },
    },
    60_000,
  );
  const at = `/session/${sessionId}`;
  const find = async (css) =>
    (
      await call("POST", `${at}/element`, { using: "css selector", value: css })
    )[ELEMENT];
  return {
    capabilities,
    find,
    go: async (url) => await call("POST", `${at}/url`, { url }, 60_000),
    title: async () => await call("GET", `${at}/title`),
    type: async (id, text) =>
      await call("POST", `${at}/element/${id}/value`, { text }),
    /** Keys pressed together, held in order. */
    chord: async (...keys) => {
      await call("POST", `${at}/actions`, {
        actions: [
          {
            type: "key",
            id: "keyboard",
            actions: [
              ...keys.map((value) => ({ type: "keyDown", value })),
              ...keys.toReversed().map((value) => ({ type: "keyUp", value })),
            ],
          },
        ],
      });
    },
    click: async (id) => await call("POST", `${at}/element/${id}/click`, {}),
    /** The element a script returns, or nothing. */
    element: async (source, ...args) =>
      (await call("POST", `${at}/execute/sync`, { script: source, args }))?.[
        ELEMENT
      ],
    /** Keys and texts typed one after the other into what has the focus. */
    keys: async (...parts) => {
      const actions = parts.flatMap((part) =>
        [...part].flatMap((value) => [
          { type: "keyDown", value },
          { type: "keyUp", value },
        ]),
      );
      await call("POST", `${at}/actions`, {
        actions: [{ type: "key", id: "keyboard", actions }],
      });
    },
    window: async () => await call("GET", `${at}/window`),
    /** Leaves one tab, whatever a stopped row left open. */
    oneTab: async () => {
      const [first, ...others] = await call("GET", `${at}/window/handles`);
      for (const handle of others) {
        await call("POST", `${at}/window`, { handle });
        await call("DELETE", `${at}/window`);
      }
      await call("POST", `${at}/window`, { handle: first });
    },
    newTab: async () => {
      const { handle } = await call("POST", `${at}/window/new`, {
        type: "tab",
      });
      await call("POST", `${at}/window`, { handle });
      return handle;
    },
    toTab: async (handle) => await call("POST", `${at}/window`, { handle }),
    closeTab: async () => await call("DELETE", `${at}/window`),
    evaluate: async (source) =>
      await call("POST", `${at}/execute/sync`, { script: source, args: [] }),
    /** Runs the body of an async function and waits for what it returns. */
    evaluateAsync: async (source, ...args) =>
      await call(
        "POST",
        `${at}/execute/async`,
        {
          script: `const done = arguments[arguments.length - 1]; const args = [...arguments].slice(0, -1); (async () => {${source}})().then((value) => done({ value }), (error) => done({ error: String(error) }));`,
          args,
        },
        60_000,
      ),
    picture: async (name) => {
      const image = await call("GET", `${at}/screenshot`);
      writeFileSync(`${OUT}/${name}.png`, Buffer.from(image, "base64"));
    },
    quit: async () => {
      await call("DELETE", at).catch((error) => say(`quit: ${error.message}`));
      driver.kill();
    },
  };
};
