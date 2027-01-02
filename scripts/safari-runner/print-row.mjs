// Row 5: a 35 page document in a Safari without the driver, where the print
// window is allowed. Its picture shows the page count.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";

import { apiUploadDocx } from "../../apps/web/e2e/helpers/api";
import { createTestWorkspace } from "../../apps/web/e2e/helpers/workspace";
import { openApi } from "./api.mjs";
import {
  openPlainSafari,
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
import { SIGN_IN, WEB } from "./page.mjs";

const run = promisify(execFile);
const PERSON = "test@stella.dev";
const PAGES = 35;
const SENTENCE =
  "The Supplier shall deliver the Goods to the Customer at the agreed place and time. The Customer shall inspect the Goods without undue delay and shall notify the Supplier of any defect in writing.";

const paragraph = (text, properties = "") =>
  `<w:p>${properties}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const longDocument = async () => {
  const folder = `${process.env.RUNNER_TEMP}/long-document`;
  await mkdir(`${folder}/word`, { recursive: true });
  await mkdir(`${folder}/_rels`, { recursive: true });
  const pages = Array.from({ length: PAGES }, (_, index) => {
    const number = index + 1;
    const title = paragraph(
      `Article ${number} (test document, page ${number} of ${PAGES})`,
      index === 0 ? "" : "<w:pPr><w:pageBreakBefore/></w:pPr>",
    );
    const clauses = [1, 2, 3, 4, 5, 6].map((clause) =>
      paragraph(`${number}.${clause} ${SENTENCE}`),
    );
    return title + clauses.join("");
  });
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const office = "http://schemas.openxmlformats.org";
  await writeFile(
    `${folder}/[Content_Types].xml`,
    `${head}<Types xmlns="${office}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  await writeFile(
    `${folder}/_rels/.rels`,
    `${head}<Relationships xmlns="${office}/package/2006/relationships"><Relationship Id="rId1" Type="${office}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  await writeFile(
    `${folder}/word/document.xml`,
    `${head}<w:document xmlns:w="${office}/wordprocessingml/2006/main"><w:body>${pages.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
  );
  await run("zip", ["-q", "-r", "../long.docx", "."], { cwd: folder });
  return await readFile(`${process.env.RUNNER_TEMP}/long.docx`);
};

const api = await openApi(PERSON);
const matter = await createTestWorkspace(api, "print");
const { entityId, fieldId } = await apiUploadDocx(
  api,
  matter.id,
  matter.filePropertyId,
  {
    name: "Supply terms.docx",
    mimeType: DOCX_MIME_TYPE,
    buffer: await longDocument(),
  },
);
await api.dispose();

const target = `${WEB}/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`;
const statement = {
  [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
    PROFESSIONAL_USE_STATEMENT_VERSION,
};
// The proxy serves this page on the API's address, where the sign-in belongs.
await writeFile(
  process.env.OPEN_PAGE,
  `<!doctype html><title>Opening</title><script type="module">const args = ${JSON.stringify([PERSON, statement])}; const answer = await (async () => {${SIGN_IN}})(); document.title = "sign-in " + answer.join(" "); location.replace(${JSON.stringify(target)});</script>`,
);

const control = async (what) => {
  const answer = await fetch(`http://127.0.0.1:3445/${what}`, {
    signal: AbortSignal.timeout(5000),
  });
  return await answer.text();
};
const tell = (what, answer) => say(`${what} ${JSON.stringify(answer)}`);
const printOn = async (build) => {
  await control(build);
  await control("help");
  say(`${build}, row 5 our Print starts, canvas helped`);
  await openPlainSafari(`${WEB}/safari-runner/open`);
  await wait(5000);
  tell("resized", await resizeWindow(900, 640));
  let open = false;
  for (let attempt = 0; attempt < 15 && !open; attempt += 1) {
    await wait(3000);
    open = (await control("seen")).includes("documentOpen");
  }
  say(`document on the page: ${open}`);
  if (!open) {
    await screen(`row-5-${build}-no-document`);
    return;
  }
  let pressed = false;
  for (let attempt = 0; attempt < 10 && !pressed; attempt += 1) {
    await wait(2000);
    if ((await control("seen")).includes("for a key")) {
      tell("key", await pressKey(" "));
      await wait(1000);
    }
    pressed = (await control("seen")).includes('pressed\\":\\"print');
  }
  await wait(15_000);
  await screen(`row-5-${build}-print`);
  tell("windows", await windowsOfSafari());
  tell("print window", await textsOfPrintWindow());
  say(
    pressed
      ? `${build}, row 5: read the page count in the picture`
      : `${build}, row 5 not started: Print was not reached`,
  );
  tell("Escape", await pressEscape());
  await wait(3000);
  const all = JSON.parse(await control("seen"));
  const told = all.filter((note) => !note.includes('"counts"'));
  say(`notes ${all.length}, the last one ${all.at(-1)?.slice(0, 300)}`);
  for (const note of told) {
    say(`note ${note.slice(0, 500)}`);
  }
};
// The open document prints itself on Cmd+P, drawn pages and no PDF.
const PAPER_SETTINGS = {
  Letter: { id: "na-letter", locale: "en_US", metric: "false" },
  A4: { id: "iso-a4", locale: "en_GB", metric: "true" },
};
const setPaper = async (paper) => {
  const { id, locale, metric } = PAPER_SETTINGS[paper];
  for (const words of [
    ["com.apple.print.PrintingPrefs", "DefaultPaperID", "-string", id],
    ["-g", "AppleLocale", "-string", locale],
    ["-g", "AppleMetricUnits", "-bool", metric],
  ]) {
    await run("defaults", ["write", ...words], { timeout: 10_000 });
  }
};
const printDocumentItself = async (paper) => {
  await setPaper(paper);
  await control("candidate");
  await control("help-leave-keys");
  say(`${paper}: the document's own Print starts, canvas helped`);
  await openPlainSafari(`${WEB}/safari-runner/open`);
  await wait(5000);
  tell("resized", await resizeWindow(900, 640));
  let open = false;
  for (let attempt = 0; attempt < 15 && !open; attempt += 1) {
    await wait(3000);
    open = (await control("seen")).includes("documentOpen");
  }
  say(`${paper}: document on the page: ${open}`);
  let focused = false;
  for (let attempt = 0; attempt < 15 && !focused; attempt += 1) {
    await wait(2000);
    focused = (await control("seen")).includes("in the editor");
  }
  say(`${paper}: the editor has the focus: ${focused}`);
  await screen(`word-${paper}-before`);
  tell("Cmd+P", await pressKey("p", " using command down"));
  await wait(20_000);
  await screen(`word-${paper}-print`);
  tell("windows", await windowsOfSafari());
  tell("print window", await textsOfPrintWindow());
  tell("Escape", await pressEscape());
  await wait(3000);
  await screen(`word-${paper}-after`);
  for (const note of JSON.parse(await control("seen"))) {
    if (!note.includes('"counts"')) {
      say(`note ${note.slice(0, 500)}`);
    }
  }
};
const papers = (process.env.PAPERS ?? "").split(",").filter(Boolean);
for (const paper of papers) {
  await printDocumentItself(paper);
  tell("quit", await quitPlainSafari());
  await wait(2000);
}
const builds =
  papers.length > 0 ? "" : (process.env.BUILDS ?? "candidate,second");
for (const build of builds.split(",").filter(Boolean)) {
  await printOn(build);
  tell("quit", await quitPlainSafari());
  await wait(2000);
}
