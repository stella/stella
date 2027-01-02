// Does a runner let Safari be driven, print and be seen from outside?
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

import {
  clickOnPage,
  openPlainSafari,
  openSafari,
  pressEscape,
  quitPlainSafari,
  say,
  screen,
  textsOfPage,
  textsOfPrintWindow,
  wait,
  windowsOfSafari,
} from "./driver.mjs";

const PAGE_PORT = 8443;
const tls = process.env.TLS_DIR;
const timing = readFileSync(new URL("print-timing.html", import.meta.url));
const plain = `<!doctype html><title>Probe</title><h1>Probe page</h1>
<button id="print" onclick="window.print()">Print</button>
<input aria-label="Field"><output id="keys"></output>
<script>addEventListener("keydown", (e) => { document.querySelector("#keys").textContent += (e.metaKey ? "Meta+" : "") + e.key + " "; });</script>
<p style="break-before:page">Second page</p>`;

const server = createServer(
  {
    key: readFileSync(`${tls}/key.pem`),
    cert: readFileSync(`${tls}/cert.pem`),
  },
  (request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(request.url === "/timing" ? timing : plain);
  },
);
await new Promise((resolve) => {
  server.listen(PAGE_PORT, "127.0.0.1", resolve);
});

const META = "\uE03D";
const site = `https://127.0.0.1:${PAGE_PORT}`;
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

const printAndClose = async (label, name, openFor) => {
  tell(`${name} click`, await clickOnPage(label));
  await wait(openFor);
  await screen(`${name}-open`);
  tell(`${name} windows`, await windowsOfSafari());
  tell(`${name} texts`, await textsOfPrintWindow());
  tell(`${name} Escape`, await pressEscape());
  await wait(2000);
  await screen(`${name}-after`);
  tell(`${name} windows after`, await windowsOfSafari());
};

await part("plain", async () => {
  await openPlainSafari(`${site}/`);
  await wait(8000);
  await screen("plain-start");
  tell("plain windows", await windowsOfSafari());
  tell("plain page", await textsOfPage());
  await printAndClose("Print", "plain-print", 5000);

  await openPlainSafari(`${site}/timing`);
  await wait(5000);
  for (const [turn, number] of [1, 2, 3, 2].entries()) {
    // The third button asks for its window only after six seconds.
    await printAndClose(
      `${number}. Print`,
      `timing-${turn + 1}-button-${number}`,
      { 1: 5000, 2: 6000, 3: 11_000 }[number],
    );
  }
  tell("times", await textsOfPage());
});
tell("quit", await quitPlainSafari());
await wait(3000);

await part("driven", async () => {
  const safari = await openSafari();
  const { browserVersion, platformName } = safari.capabilities;
  say(`Safari ${browserVersion} on ${platformName}`);
  try {
    await safari.go(`${site}/`);
    await wait(3000);
    await safari.picture("driven-page");
    await screen("driven-screen");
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
