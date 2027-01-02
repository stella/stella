// Does a runner let Safari be driven, print and be seen from outside?
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

import {
  openSafari,
  pressEscape,
  say,
  screen,
  textsOfPrintWindow,
  wait,
  windowsOfSafari,
} from "./driver.mjs";

const PAGE_PORT = 8443;
const tls = process.env.TLS_DIR;
const timing = readFileSync(new URL("print-timing.html", import.meta.url));
const plain = `<!doctype html><title>Probe</title><h1>Probe page</h1>
<button id="print" onclick="window.print()">Print</button>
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

const safari = await openSafari();
const { browserVersion, platformName } = safari.capabilities;
say(`Safari ${browserVersion} on ${platformName}`);

/** A print window holds the click's answer back, so nobody waits for it. */
const pressAndLook = async (button, name, openFor) => {
  const clicked = safari.click(button).then(
    () => say(`${name}: click answered`),
    (error) => say(`${name}: click ended with ${error.message}`),
  );
  await wait(openFor);
  await screen(`${name}-open`);
  say(`${name}: windows ${JSON.stringify(await windowsOfSafari())}`);
  const escaped = await pressEscape();
  say(`${name}: Escape ${JSON.stringify(escaped)}`);
  await wait(2000);
  await screen(`${name}-after`);
  await Promise.race([clicked, wait(5000)]);
};

try {
  await safari.go(`https://127.0.0.1:${PAGE_PORT}/`);
  say(`https page opened: ${await safari.title()}`);
  await screen("start");

  const print = await safari.find("#print");
  const first = safari.click(print).catch((error) => say(error.message));
  await wait(5000);
  say(`print window texts ${JSON.stringify(await textsOfPrintWindow())}`);
  await screen("print-texts");
  say(`Escape ${JSON.stringify(await pressEscape())}`);
  await Promise.race([first, wait(5000)]);
  await screen("print-closed");

  await safari.go(`https://127.0.0.1:${PAGE_PORT}/timing`);
  for (const [turn, number] of [1, 2, 3, 2].entries()) {
    const button = await safari.find(`button:nth-of-type(${number})`);
    // The third button asks for its window only after six seconds.
    await pressAndLook(
      button,
      `timing-${turn + 1}-button-${number}`,
      { 1: 5000, 2: 6000, 3: 11_000 }[number],
    );
  }
  say(
    `times:\n${await safari.evaluate("return document.querySelector('#log').textContent")}`,
  );
  await safari.picture("timing-page");
} catch (error) {
  say(`stopped: ${error.message}`);
  await screen("stopped");
  process.exitCode = 1;
} finally {
  await safari.quit();
  server.close();
}
