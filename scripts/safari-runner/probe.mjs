// Does a runner let Safari be driven, paint, print and be seen from outside?
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

import {
  openPlainSafari,
  openSafari,
  pressEscape,
  pressKey,
  quitPlainSafari,
  resizeWindow,
  say,
  screen,
  textsOfPrintWindow,
  wait,
  windowsOfSafari,
} from "./driver.mjs";

const PAGE_PORT = 8443;
const COMMAND = " using command down";
const META = "\uE03D";
const site = `https://127.0.0.1:${PAGE_PORT}`;
const tls = process.env.TLS_DIR;
const pages = {
  "/colour": `<!doctype html><title>Colour</title><body style="background:#0a7d32;color:#fff;font:60px sans-serif">Painted`,
  "/timing": readFileSync(new URL("print-timing.html", import.meta.url)),
  "/": `<!doctype html><title>Probe</title><h1>Probe page</h1>
<input aria-label="Field"><output id="keys"></output>
<script>addEventListener("keydown", (e) => { document.querySelector("#keys").textContent += (e.metaKey ? "Meta+" : "") + e.key + " "; });</script>`,
};
let times = "";

const server = createServer(
  {
    key: readFileSync(`${tls}/key.pem`),
    cert: readFileSync(`${tls}/cert.pem`),
  },
  async (request, response) => {
    const { pathname } = new URL(request.url, site);
    if (pathname === "/times") {
      times = Buffer.concat(await request.toArray()).toString("utf8");
      response.writeHead(204).end();
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(pages[pathname] ?? "");
  },
);
await new Promise((resolve) => {
  server.listen(PAGE_PORT, "127.0.0.1", resolve);
});

const tell = (what, answer) => say(`${what} ${JSON.stringify(answer)}`);

const part = async (name, work) => {
  try {
    await work();
    say(`${name}: done`);
  } catch (error) {
    say(`${name}: stopped, ${error.message}`);
    await screen(`${name}-stopped`);
    process.exitCode = 1;
  }
};

const printAndClose = async (name, press, openFor) => {
  tell(`${name} key`, await press());
  await wait(openFor);
  await screen(`${name}-open`);
  tell(`${name} windows`, await windowsOfSafari());
  tell(`${name} texts`, await textsOfPrintWindow());
  tell(`${name} Escape`, await pressEscape());
  await wait(2000);
  await screen(`${name}-after`);
  tell(`${name} windows after`, await windowsOfSafari());
};

await part("paint", async () => {
  await openPlainSafari(`${site}/colour`);
  await wait(6000);
  await screen("paint-1-opened");
  tell("resized", await resizeWindow(800, 560));
  await wait(3000);
  await screen("paint-2-resized");
});

await part("print", async () => {
  await printAndClose("menu", async () => await pressKey("p", COMMAND), 5000);
  const pressButton = async (name, number) => {
    // The third button asks for its window only after six seconds.
    await printAndClose(
      `${name}-button-${number}`,
      async () => await pressKey(String(number)),
      { 1: 5000, 2: 6000, 3: 11_000 }[number],
    );
  };
  await openPlainSafari(`${site}/timing`);
  await wait(5000);
  for (const [turn, number] of [1, 2, 3, 2].entries()) {
    await pressButton(`timing-${turn + 1}`, number);
  }
  say(`times\n${times}`);
  // The same waits as the first print of a page.
  for (const number of [2, 3]) {
    times = "";
    await openPlainSafari(`${site}/timing?fresh=${number}`);
    await wait(5000);
    await pressButton("fresh", number);
    say(`times of a fresh page\n${times}`);
  }
});
tell("quit", await quitPlainSafari());
await wait(3000);

await part("driven", async () => {
  const safari = await openSafari();
  const { browserVersion, platformName } = safari.capabilities;
  say(`Safari ${browserVersion} on ${platformName}`);
  try {
    await safari.go(`${site}/colour`);
    await wait(3000);
    await safari.picture("driven-colour");
    await safari.go(`${site}/`);
    await safari.type(await safari.find("input"), "typed");
    await safari.chord(META, "k");
    const typed = await safari.evaluate(
      `return [document.querySelector("input").value, document.querySelector("#keys").textContent, document.visibilityState, String(document.hasFocus())]`,
    );
    tell("driven keys", typed);
    await safari.picture("driven-typed");
  } finally {
    await safari.quit();
  }
});
server.close();
