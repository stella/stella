// How this Safari prints seven pages with the headers of the app's pages and
// without them: a PDF in a hidden frame, drawn pages in a frame of the page's
// own, a PDF in a tab. Each starts with a key pressed by the system.
import { writeFileSync } from "node:fs";

import { textPdf } from "../../apps/web/e2e/helpers/pdf";
import {
  openPlainSafari,
  pressEscape,
  pressKey,
  quitPlainSafari,
  say,
  screen,
  textsOfPrintWindow,
  wait,
  windowsOfSafari,
} from "./driver.mjs";
import { WEB } from "./page.mjs";

const control = async (what) => {
  const answer = await fetch(`http://127.0.0.1:3445/${what}`, {
    signal: AbortSignal.timeout(5000),
  });
  return await answer.text();
};
const notes = async () => JSON.parse(await control("seen")).join(" ");

const PAGES_OF_IT = 7;
const PDF = textPdf(
  Array.from({ length: PAGES_OF_IT }, (_, index) => [
    `Page ${index + 1} of ${PAGES_OF_IT}`,
  ]),
).toString("base64");
const page = (script) => `<!doctype html><title>print</title>
<style>html,body{margin:0;height:100%}button{display:block;width:100%;height:60%;font-size:40px}</style>
<button>Print</button><script>
const tell = (what) => navigator.sendBeacon("/safari-runner/note", JSON.stringify({ at: Math.round(performance.now()), ...what }));
const step = (name, run) => { try { const value = run(); tell({ [name]: "done", value: String(value) }); return value; } catch (error) { tell({ [name]: "throws " + error }); } };
addEventListener("error", (event) => tell({ error: event.message }));
addEventListener("unhandledrejection", (event) => tell({ error: String(event.reason) }));
addEventListener("securitypolicyviolation", (event) => tell({ refused: event.effectiveDirective, what: event.blockedURI }));
const button = document.querySelector("button");
addEventListener("load", () => setTimeout(() => { button.focus(); tell({ ready: document.hasFocus(), isolated: window.crossOriginIsolated }); }, 500));
const pdf = () => URL.createObjectURL(new Blob([Uint8Array.from(atob("${PDF}"), (sign) => sign.charCodeAt(0))], { type: "application/pdf" }));
const active = () => navigator.userActivation?.isActive;
${script}
</script>`;
// The order of the app's own print: a request, the frame, then three steps.
const pdfInFrame = page(`button.addEventListener("click", async (event) => {
  tell({ click: event.isTrusted });
  await fetch("/safari-runner/open");
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  frame.src = pdf();
  frame.addEventListener("load", () => {
    const own = frame.contentWindow;
    tell({ frame: "load", window: own !== null, active: active() });
    step("its document", () => own.document.contentType);
    step("addEventListener", () => own.addEventListener("afterprint", () => tell({ print: "afterprint" })));
    step("print()", () => own.print());
  });
  document.body.append(frame);
});`);
// Every page is a picture with a line of text under it.
const ownFrame = page(`button.addEventListener("click", async (event) => {
  tell({ click: event.isTrusted });
  await fetch("/safari-runner/open");
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none";
  document.body.append(frame);
  const target = frame.contentDocument;
  const style = target.createElement("style");
  style.textContent = "@page{size:A4;margin:0}body{margin:0}section{width:210mm;height:296mm;break-after:page;overflow:hidden}section:last-child{break-after:auto}img{display:block;width:210mm;height:200mm}";
  target.head.append(style);
  for (let number = 1; number <= ${PAGES_OF_IT}; number += 1) {
    const canvas = document.createElement("canvas");
    canvas.width = 800; canvas.height = 760;
    const pen = canvas.getContext("2d", { willReadFrequently: true });
    pen.fillStyle = "#cfe3fb"; pen.fillRect(0, 0, 800, 760);
    pen.fillStyle = "#000"; pen.font = "90px sans-serif"; pen.fillText("Picture " + number, 60, 300);
    const section = target.createElement("section");
    const image = target.createElement("img");
    image.src = canvas.toDataURL("image/png");
    const line = target.createElement("p");
    line.style.fontSize = "60px";
    line.textContent = "Text " + number;
    section.append(image, line);
    target.body.append(section);
  }
  const shown = await Promise.all([...target.images].map(async (image) => { try { await image.decode(); return image.naturalWidth; } catch (error) { return String(error); } }));
  tell({ pictures: shown.join(), active: active() });
  const own = frame.contentWindow;
  step("addEventListener", () => own.addEventListener("afterprint", () => tell({ print: "afterprint" })));
  own.focus();
  step("print()", () => own.print());
});`);
// The tab opens with the click and gets its PDF when that has come.
const ownTab = page(`button.addEventListener("click", async (event) => {
  tell({ click: event.isTrusted });
  const tab = step("open()", () => window.open("", "_blank"));
  await fetch("/safari-runner/open");
  await new Promise((done) => { setTimeout(done, 2000); });
  step("its address", () => { tab.location.href = pdf(); });
});`);
const ROWS = [
  {
    name: "pdf-frame-app-headers",
    headers: "isolation policy",
    of: pdfInFrame,
  },
  { name: "pdf-frame-isolation", headers: "isolation", of: pdfInFrame },
  { name: "pdf-frame-policy", headers: "policy", of: pdfInFrame },
  { name: "own-frame-app-headers", headers: "isolation policy", of: ownFrame },
  { name: "own-tab-app-headers", headers: "isolation policy", of: ownTab },
];

for (const { name, headers, of } of ROWS) {
  writeFileSync(process.env.OPEN_PAGE, `<!--headers ${headers}-->${of}`);
  await control("record");
  await openPlainSafari(`${WEB}/safari-runner/open`);
  for (let tries = 0; tries < 40; tries += 1) {
    await wait(1000);
    if ((await notes()).includes("ready")) {
      break;
    }
  }
  say(`${name}: key ${JSON.stringify(await pressKey(" "))}`);
  await wait(7000);
  if (of === ownTab) {
    await screen(`${name}-open`);
    say(
      `${name}: Cmd+P ${JSON.stringify(await pressKey("p", " using command down"))}`,
    );
    await wait(6000);
  }
  await screen(name);
  say(`${name}: windows ${JSON.stringify(await windowsOfSafari())}`);
  say(
    `${name}: print window ${JSON.stringify(await textsOfPrintWindow()).slice(0, 300)}`,
  );
  await pressEscape();
  await wait(2000);
  say(`${name}: notes ${await notes()}`);
  await quitPlainSafari();
  await wait(2000);
}
