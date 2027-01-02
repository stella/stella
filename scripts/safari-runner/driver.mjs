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

/** A real click of the mouse on what the screen reader calls `label`. */
export const clickOnPage = async (label) =>
  await script(
    events(
      `set frontmost to true\nrepeat with e in entire contents of window 1\ntry\nif role of e is "AXButton" and ((name of e as text) contains "${label}" or (description of e as text) contains "${label}") then\nset {x, y} to position of e\nset {w, h} to size of e\nclick at {x + w / 2, y + h / 2}\nreturn "clicked at " & x & "," & y\nend if\nend try\nend repeat\nreturn "not found"`,
    ),
  );

/** What a screen reader finds on the page itself. */
export const textsOfPage = async () =>
  await script(
    events(
      `set found to ""\nrepeat with e in entire contents of window 1\ntry\nif role of e is "AXStaticText" then set found to found & (value of e as text) & linefeed\nend try\nend repeat\nreturn found`,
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
    { capabilities: { alwaysMatch: { browserName: "safari" } } },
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
    evaluate: async (source) =>
      await call("POST", `${at}/execute/sync`, { script: source, args: [] }),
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
