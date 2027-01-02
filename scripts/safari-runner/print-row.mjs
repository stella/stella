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
  clickAt,
  openPlainSafari,
  pressEscape,
  quitPlainSafari,
  resizeWindow,
  say,
  screen,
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
/** The last place the page named for a button, or nothing. */
const placeOf = async (name) =>
  JSON.parse(await control("seen"))
    .map((note) => JSON.parse(note))
    .findLast(({ place }) => place === name);
const pressButton = async (name) => {
  let place;
  for (let attempt = 0; attempt < 10 && !place; attempt += 1) {
    await wait(1000);
    place = await placeOf(name);
  }
  if (!place) {
    say(`${name} is not on the page`);
    return false;
  }
  tell(
    `click ${name} at ${place.x}, ${place.y}`,
    await clickAt(place.x, place.y),
  );
  return true;
};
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
  await wait(3000);
  const pressed =
    (await pressButton("actions")) && (await pressButton("print"));
  await wait(15_000);
  await screen(`row-5-${build}-print`);
  tell("windows", await windowsOfSafari());
  say(
    pressed
      ? `${build}, row 5: read the page count in the picture`
      : `${build}, row 5 not started: Print was not reached`,
  );
  tell("Escape", await pressEscape());
  await wait(2000);
};
for (const build of ["candidate", "second"]) {
  await printOn(build);
  tell("quit", await quitPlainSafari());
  await wait(2000);
}
