// How this Safari prints the same PDF from a hidden frame, from a frame in
// sight and from a tab of its own. Each starts with a key pressed by the
// system on a button that has the focus.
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

const PDF = textPdf(
  Array.from({ length: 7 }, (_, index) => [`Page ${index + 1} of 7`]),
).toString("base64");
const head = `<!doctype html><title>print</title><style>html,body{margin:0;height:100%}button{display:block;width:100%;height:60%;font-size:40px}</style><script>
const tell = (what) => navigator.sendBeacon("/safari-runner/note", JSON.stringify({ at: Math.round(performance.now()), ...what }));
const url = URL.createObjectURL(new Blob([Uint8Array.from(atob("${PDF}"), (sign) => sign.charCodeAt(0))], { type: "application/pdf" }));
addEventListener("load", () => setTimeout(() => { document.querySelector("button").focus(); tell({ ready: document.hasFocus() }); }, 500));
</script>`;
// The same steps as the app's own print: a request first, then the frame.
const framed = (style) => `${head}<button autofocus>Print</button><script>
document.querySelector("button").focus();
document.querySelector("button").addEventListener("click", async (event) => {
  tell({ click: event.isTrusted });
  await fetch("/safari-runner/open");
  const frame = document.createElement("iframe");
  frame.style.cssText = "${style}";
  frame.src = url;
  frame.addEventListener("error", () => tell({ frame: "error" }));
  frame.addEventListener("load", () => {
    const own = frame.contentWindow;
    for (const type of ["beforeprint", "afterprint"]) own.addEventListener(type, () => tell({ print: type }));
    tell({ frame: "load", kind: own.document?.contentType, active: navigator.userActivation?.isActive });
    try { own.print(); tell({ print: "returned" }); } catch (error) { tell({ print: String(error) }); }
  });
  document.body.append(frame);
});
</script>`;
// A link of the same kind, pressed from a button so the key reaches it.
const inTab = `${head}<button autofocus>Open the PDF</button><a target="_blank">link</a><script>
document.querySelector("a").href = url;
document.querySelector("button").focus();
document.querySelector("button").addEventListener("click", (event) => { tell({ click: event.isTrusted }); document.querySelector("a").click(); });
</script>`;
const PAGES = {
  hidden: framed("display:none"),
  "in sight": framed("width:60%;height:35%"),
  tab: inTab,
};

for (const [name, page] of Object.entries(PAGES)) {
  writeFileSync(process.env.OPEN_PAGE, page);
  await control("record");
  await openPlainSafari(`${WEB}/safari-runner/open`);
  for (let tries = 0; tries < 40; tries += 1) {
    await wait(1000);
    if ((await notes()).includes("ready")) {
      break;
    }
  }
  say(`${name}: before the key ${await notes()}`);
  say(`${name}: key ${JSON.stringify(await pressKey(" "))}`);
  await wait(6000);
  if (name === "tab") {
    await screen("print-tab-open");
    say(
      `${name}: Cmd+P ${JSON.stringify(await pressKey("p", " using command down"))}`,
    );
    await wait(5000);
  }
  await wait(4000);
  await screen(`print-${name.replace(" ", "-")}`);
  say(`${name}: windows ${JSON.stringify(await windowsOfSafari())}`);
  say(
    `${name}: print window ${JSON.stringify(await textsOfPrintWindow()).slice(0, 900)}`,
  );
  await pressEscape();
  await wait(1500);
  say(`${name}: notes ${await notes()}`);
  await quitPlainSafari();
  await wait(2000);
}
