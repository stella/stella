// The rows a release is checked by in Safari, each once, judged by the stored
// file. The record says "ok" or "not ok" and technical lines only.
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";

import {
  apiDownloadFileField,
  apiUploadDocx,
  E2E_API_ORIGIN,
} from "../../apps/web/e2e/helpers/api";
import {
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
} from "../../apps/web/e2e/helpers/docx";
import { readPdfPages, textPdf } from "../../apps/web/e2e/helpers/pdf";
import { createTestWorkspace } from "../../apps/web/e2e/helpers/workspace";
import { openApi } from "./api.mjs";
import { say, screen, wait } from "./driver.mjs";
import { openPage, signIn, until, WEB } from "./page.mjs";

const run = promisify(execFile);
const PERSON = "test@stella.dev";
const STATEMENT = {
  [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
    PROFESSIONAL_USE_STATEMENT_VERSION,
};
// No two rows share a file name, so a click never meets a document of another.
let files = 0;
const leaseName = () => {
  files += 1;
  return `Lease ${files}.docx`;
};
const PLAN = "Schedule.pdf";
const FIRST = "FIRSTWORDING";
const LATER = "LATERWORDING";
const ASLEEP_MS = 5 * 60_000 + 10_000;

// The app cannot start where a pixel cannot be read, so the proxy helps there;
// "canvas helped" stands over every result of this run.
const control = async (what) =>
  await fetch(`http://127.0.0.1:3445/${what}`, {
    signal: AbortSignal.timeout(5000),
  });
/** Starts the proxy's notes anew, with the help and without the recorder. */
const clearNotes = async () => {
  await control("help");
  await control("notes");
};
await clearNotes();
say("canvas helped");

const api = await openApi(PERSON);
const page = await openPage();
const { safari } = page;

const line = async (what) => {
  const answer = await fetch(`http://127.0.0.1:3445/${what}`, {
    signal: AbortSignal.timeout(5000),
  });
  say(`line ${what} ${answer.status}`);
};
/** Stops or continues Safari's page processes, as sleep does. */
const signalPages = async (signal) => {
  const { stdout } = await run("pgrep", ["-f", "com.apple.WebKit.WebContent"]);
  const pids = stdout.trim().split("\n").map(Number);
  for (const pid of pids) {
    process.kill(pid, signal);
  }
  say(`${signal} ${pids.length} page processes`);
};

/** A new matter whose address leads to its table. */
const newMatter = async (label) => {
  const matter = await createTestWorkspace(api, label);
  const answer = await api.get(`${E2E_API_ORIGIN}/v1/views/${matter.id}`);
  const views = await answer.json();
  const table = views.find(({ layout }) => layout.type === "table");
  return { ...matter, overviewId: matter.viewId, viewId: table.id };
};
const newLease = async (label) => {
  const matter = await newMatter(label);
  const buffer = await readFile("apps/web/e2e/fixtures/simple.docx");
  const fileName = leaseName();
  const file = { name: fileName, mimeType: DOCX_MIME_TYPE, buffer };
  const { entityId } = await apiUploadDocx(
    api,
    matter.id,
    matter.filePropertyId,
    file,
  );
  return { ...matter, entityId, fileName };
};
const stored = async ({ id, entityId }) => {
  const { versions } = await readDocumentHistory(
    api,
    `/entities/${id}/entity/${entityId}`,
  );
  const fieldId = versions.at(0)?.file?.fieldId;
  const file = await apiDownloadFileField(api, id, fieldId);
  return { versions: versions.length, file };
};
const storedText = async (matter) => {
  const { versions, file } = await stored(matter);
  const text = plainDocumentText(await readDocumentXml(file));
  const held = {
    versions,
    first: text.includes(FIRST),
    later: text.includes(LATER),
  };
  say(`file ${JSON.stringify(held)}`);
  return held;
};
/** The stored file once it holds the first text, or as it is at the end. */
const settledText = async (matter) => {
  let held = await storedText(matter);
  for (let attempt = 0; attempt < 10 && !held.first; attempt += 1) {
    await wait(3000);
    held = await storedText(matter);
  }
  return held;
};
/** The copies the server keeps beside the document, and what they hold. */
const keptCopies = async ({ id, entityId }) => {
  const at = `${E2E_API_ORIGIN}/v1/entities/${id}/entity/${entityId}/unsaved-copies`;
  const answer = await api.get(at);
  if (!answer.ok()) {
    say(`kept copies not read: ${answer.status()}`);
    return [];
  }
  const listed = await answer.json();
  const copies = [];
  for (const copy of listed.copies) {
    const file = await api.get(`${at}/${copy.id}?revision=${copy.revision}`);
    const text = plainDocumentText(await readDocumentXml(await file.body()));
    copies.push({ first: text.includes(FIRST), later: text.includes(LATER) });
  }
  say(`kept copies ${answer.status()} ${JSON.stringify(copies)}`);
  return copies;
};
const shown = async () => {
  const text = await page.texts(".layout-run-text");
  return { first: text.includes(FIRST), later: text.includes(LATER) };
};
/** What stands on the page and what the API answered last, for a stopped row. */
const tellPage = async (number) => {
  const answers = await fetch("http://127.0.0.1:3445/answers", {
    signal: AbortSignal.timeout(5000),
  });
  const text = await safari
    .evaluate("return document.body.innerText")
    .catch((error) => `no text: ${error.message}`);
  await writeFile(
    `${process.env.OUT_DIR}/row-${number}-page.txt`,
    `${await page.path().catch(() => "no address")}\n\n${text}\n\n${await answers.text()}\n`,
  );
};
const openLease = async (matter) => {
  await page.openMatter(matter);
  await page.openFile(matter.fileName);
  await until("the document", async () => await page.see(".layout-run-text"));
};

const searchField = async () =>
  await safari.element(
    `return [...document.querySelectorAll('[role="dialog"] input')].find((node) => node.getBoundingClientRect().width > 0) ?? null;`,
  );
/** Key first; without a window, whether the key arrived and what a click does. */
const searchByKey = async () => {
  const matter = await newLease("search");
  await page.openMatter(matter);
  await until(
    "the file",
    async () => await page.see('[role="grid"] button', matter.fileName),
  );
  await safari.evaluate(
    `window.pressed = []; window.addEventListener("keydown", (event) => { const one = { key: event.key, meta: event.metaKey }; window.pressed.push(one); setTimeout(() => { one.taken = event.defaultPrevented; }); }, true);`,
  );
  await safari.chord("\uE03D", "k");
  const byKey = await until("the search", searchField, 10_000).catch(
    () => null,
  );
  const pressed = await safari.evaluate(
    "return { pressed: window.pressed, focus: document.hasFocus(), at: document.activeElement?.tagName }",
  );
  say(`by key ${byKey !== null}, ${JSON.stringify(pressed)}`);
  if (byKey !== null) {
    return true;
  }
  await page.clickSearch();
  const byClick = await until("the search", searchField, 10_000).catch(
    () => null,
  );
  say(`by click ${byClick !== null}`);
  return false;
};

const editsSince = async (start) =>
  (await (await control("edits")).json()).filter(({ at }) => at >= start);
/** Whether the bytes of the last save hold the text. */
const savedHolds = async (text) => {
  const body = Buffer.from(await (await control("saved")).arrayBuffer());
  const start = body.indexOf("PK\u0003\u0004");
  const end = body.lastIndexOf("PK\u0005\u0006");
  if (start === -1 || end === -1) {
    return `no file in ${body.length} bytes`;
  }
  const file = body.subarray(start, end + 22);
  return plainDocumentText(await readDocumentXml(file)).includes(text);
};
const WATCH = `
  const seen = { keys: 0, trusted: 0, first: 0, last: 0, beforeinput: 0, input: 0 };
  window.seenTyping = seen;
  addEventListener("keydown", (event) => { seen.keys += 1; seen.trusted += event.isTrusted ? 1 : 0; seen.first ||= Date.now(); seen.last = Date.now(); }, true);
  addEventListener("beforeinput", () => { seen.beforeinput += 1; }, true);
  addEventListener("input", () => { seen.input += 1; }, true);
`;
const TYPED = `
  const held = document.querySelector('[aria-label="Document content"]')?.textContent ?? "";
  const drawn = [...document.querySelectorAll(".layout-run-text")].map((node) => node.innerText).join(" ");
  return { ...window.seenTyping, inEditor: held.includes("${FIRST}"), drawn: drawn.includes("${FIRST}"), focus: document.hasFocus(), visible: document.visibilityState };
`;
const KEPT = `
  const databases = await indexedDB.databases();
  const stores = [];
  for (const { name } of databases) {
    const base = await new Promise((resolve, reject) => { const asked = indexedDB.open(name); asked.onsuccess = () => resolve(asked.result); asked.onerror = () => reject(asked.error); });
    for (const store of base.objectStoreNames) {
      const count = await new Promise((resolve) => { const asked = base.transaction(store).objectStore(store).count(); asked.onsuccess = () => resolve(asked.result); asked.onerror = () => resolve("?"); });
      if (count !== 0) stores.push(name.replaceAll(/[\\da-f-]{36}/gu, "ID") + "/" + store + " " + count);
    }
    base.close();
  }
  return stores;
`;
const clock = (ms) => new Date(ms).toISOString().slice(11, 23);
/** Every call of an edit, and whether it is an edit of this row's matter. */
const tellEdits = async (start, matter) => {
  const calls = await editsSince(start);
  const own = new Set(
    calls
      .filter(({ call, id }) => call === "POST open" && id === matter.id)
      .map(({ session }) => session),
  );
  for (const { at, call, status, size, id } of calls) {
    const mine = id === matter.id || own.has(id);
    say(
      `  ${clock(at)} ${call} ${status}, ${size} bytes, ${mine ? "this document" : "ANOTHER document"}`,
    );
  }
};
/** One start of the app reads one pixel, so more than one means a restart. */
const tellPageStarts = async () =>
  say(
    `page ${JSON.stringify(await safari.evaluate("return { starts: window.safariRunnerHelped, errors: window.safariRunnerErrors, ageMs: Date.now() - Math.round(performance.timeOrigin), path: location.pathname.slice(-12) }"))}`,
  );
/** One plain edit, typed only once the edit is really open. */
const plainEdit = async ({ pauseMs, leaveMs }) => {
  const matter = await newLease("plain");
  const start = Date.now();
  await openLease(matter);
  await safari.evaluate(WATCH);
  await page.startEditing();
  say(`editable at ${clock(Date.now())}`);
  await until("the open edit", async () => {
    const calls = (await editsSince(start)).filter(
      ({ status }) => status === 200,
    );
    return (
      calls.some(({ call }) => call === "POST open") &&
      calls.some(({ call }) => call === "GET events")
    );
  });
  say(`edit open at ${clock(Date.now())}`);
  await wait(pauseMs);
  await page.typeIntoDocument(FIRST);
  const typed = await safari.evaluate(TYPED);
  say(
    `typed ${JSON.stringify({ ...typed, first: clock(typed.first), last: clock(typed.last) })}`,
  );
  let inSave = true;
  if (leaveMs === undefined) {
    await until(
      "an answered save",
      async () =>
        (await editsSince(typed.last)).some(
          ({ call, status }) => call === "POST checkpoint" && status === 200,
        ),
      30_000,
    ).catch((error) => say(String(error.message)));
    inSave = await savedHolds(FIRST);
    await wait(2000);
    say(
      `save holds the text: ${inSave}; the panel says "${(await page.panelText()).slice(0, 120)}"`,
    );
  } else {
    await wait(leaveMs);
  }
  say(`before leaving ${JSON.stringify(await shown())}`);
  await page.closePanel();
  say(`left at ${clock(Date.now())}`);
  const { first } = await settledText(matter);
  await tellPageStarts();
  await tellEdits(start, matter);
  const kept = await safari.evaluateAsync(KEPT);
  say(`kept in the browser ${JSON.stringify(kept)}`);
  return inSave === true && first;
};
const threeTimes = async (options) => {
  const green = [];
  for (const attempt of [1, 2, 3]) {
    const done = await plainEdit(options).catch((error) => {
      say(`stopped: ${String(error.message).slice(0, 300)}`);
      return false;
    });
    say(`try ${attempt} ${done ? "ok" : "not ok"}`);
    green.push(done);
  }
  return green.every(Boolean);
};

const rows = {
  "S1 plain edit, wait for the save": async () =>
    await threeTimes({ pauseMs: 0 }),
  "S2 plain edit, 30 s before typing": async () =>
    await threeTimes({ pauseMs: 30_000 }),
  "S3 plain edit, left after 1 s": async () =>
    await threeTimes({ pauseMs: 0, leaveMs: 1000 }),
  "1 asleep, typed on": async () => {
    const matter = await newLease("asleep");
    const start = Date.now();
    await openLease(matter);
    await page.typeIntoDocument(FIRST);
    await wait(12_000);
    await tellEdits(start, matter);
    say(`last save holds the first line: ${await savedHolds(FIRST)}`);
    await line("cut");
    await signalPages("SIGSTOP");
    await wait(ASLEEP_MS);
    await signalPages("SIGCONT");
    await line("join");
    await wait(6000);
    say(
      `awake, shows ${JSON.stringify(await shown())} at ${await page.path()}`,
    );
    await page.typeIntoDocument(LATER);
    await wait(10_000);
    say(`typed on, says "${await page.words()}"`);
    await page.closePanel();
    await wait(8000);
    await storedText(matter);
    await tellEdits(start, matter);
    const copies = await keptCopies(matter);
    await openLease(matter);
    await wait(5000);
    const offered = await page.see("button", "Save as new version");
    say(
      `opened again, shows ${JSON.stringify(await shown())}, offered ${offered !== undefined}, says "${await page.words()}"`,
    );
    const { first, later } = await storedText(matter);
    return (
      (first && later) ||
      (offered !== undefined && copies.some((copy) => copy.first && copy.later))
    );
  },
  "2 sign out in the second tab": async () => {
    const matter = await newLease("sign-out");
    const start = Date.now();
    await openLease(matter);
    const firstTab = await safari.window();
    await safari.newTab();
    await page.openMatter(matter);
    const secondTab = await safari.window();
    await safari.toTab(firstTab);
    await page.typeIntoDocument(FIRST);
    await safari.toTab(secondTab);
    await page.signOut(PERSON);
    await wait(12_000);
    const signedOut = (await page.path()).startsWith("/auth");
    say(`second tab signed out: ${signedOut}, says "${await page.words()}"`);
    await tellPageStarts();
    await safari.closeTab();
    await safari.toTab(firstTab);
    await tellPageStarts();
    say(
      `first tab shows ${JSON.stringify(await shown())}, panel "${(await page.panelText()).slice(0, 160)}", says "${await page.words()}"`,
    );
    await tellEdits(start, matter);
    say(`last save holds the text: ${await savedHolds(FIRST)}`);
    await keptCopies(matter);
    if (!signedOut) {
      await page.closePanel();
      const held = await settledText(matter);
      await tellEdits(start, matter);
      return held.first;
    }
    await signIn(page, PERSON, STATEMENT);
    const { first } = await settledText(matter);
    await openLease(matter);
    await wait(5000);
    const again = await shown();
    const offered = await page.see("button", "Save as new version");
    say(
      `signed in again, shows ${JSON.stringify(again)}, offered ${offered !== undefined}, panel "${(await page.panelText()).slice(0, 160)}"`,
    );
    const copies = await keptCopies(matter);
    return first || again.first || copies.some((copy) => copy.first);
  },
  "3 closed, legal database at once": async () => {
    const matter = await newLease("close");
    const start = Date.now();
    await openLease(matter);
    await page.typeIntoDocument(FIRST);
    await page.closePanel();
    await page.openLegalDatabase();
    await until("the legal database", async () =>
      (await page.path()).startsWith("/law"),
    );
    const held = await settledText(matter);
    await tellEdits(start, matter);
    return held.first;
  },
  "W left after a second, typed on": async () => {
    const matter = await newLease("back");
    const start = Date.now();
    await openLease(matter);
    await page.typeIntoDocument(FIRST);
    await wait(1000);
    await page.closePanel();
    await page.openFile(matter.fileName);
    await until("the first line again", async () => (await shown()).first);
    await page.typeIntoDocument(LATER);
    say(`typed on, shows ${JSON.stringify(await shown())}`);
    await wait(1000);
    await page.closePanel();
    let held = await storedText(matter);
    for (let attempt = 0; attempt < 10 && !held.later; attempt += 1) {
      await wait(3000);
      held = await storedText(matter);
    }
    await tellEdits(start, matter);
    const copies = await keptCopies(matter);
    return held.first && held.later && copies.length === 0;
  },
  "4 four tabs of one matter": async () => {
    const matter = await newLease("four-tabs");
    const firstTab = await safari.window();
    const tabs = [firstTab];
    await page.openMatter(matter);
    for (let tab = 2; tab <= 4; tab += 1) {
      tabs.push(await safari.newTab());
      await page.openMatter(matter);
      say(`tab ${tab} loaded`);
    }
    for (const [index, tab] of tabs.entries()) {
      await safari.toTab(tab);
      await page.openFile(matter.fileName);
      await until(
        "the document",
        async () => await page.see(".layout-run-text"),
      );
      say(`tab ${index + 1} answered a click`);
    }
    for (const tab of tabs.slice(1)) {
      await safari.toTab(tab);
      await safari.closeTab();
    }
    await safari.toTab(firstTab);
    return true;
  },
  "6 Cmd+K opens the search": async () => {
    return await searchByKey();
  },
  "V from the overview to the table": async () => {
    const { overviewId, ...matter } = await newLease("view");
    await page.openOverview({ id: matter.id, viewId: overviewId });
    const start = Date.now();
    const tab = '[data-slot="workspace-view-switcher"] [role="tab"]';
    const folded = '[data-slot="workspace-view-overflow-trigger"]';
    await until(
      "the views",
      async () => (await page.see(tab, "Table")) ?? (await page.see(folded)),
    );
    // A narrow window folds the views it has no room for into a menu.
    if (await page.see(tab, "Table")) {
      await page.click(tab, "Table");
    } else {
      say("the views are folded");
      await page.click(folded);
      await page.click('[role="menuitem"]', "Table");
    }
    await until(
      "the file",
      async () => await page.see('[role="grid"] button', matter.fileName),
    );
    say(`table after ${Date.now() - start} ms`);
    await tellPageStarts();
    return true;
  },
  "R what reads a PDF": async (build) => {
    const dist = `${process.env[`DIST_${build}`] ?? DISTS[build]}/client/assets`;
    const worker = (name) => {
      const file = readdirSync(dist).find(
        (each) =>
          each.startsWith(`${name}-`) &&
          !each.startsWith(`${name}-client-`) &&
          each.endsWith(".js"),
      );
      return `/assets/${file}`;
    };
    await safari.go(`${WEB}/safari-runner/open`);
    await until(
      "an empty page of the app",
      async () =>
        (await safari.evaluate("return location.pathname")) ===
        "/safari-runner/open",
    );
    const { value, error } = await safari.evaluateAsync(
      READ_PDF,
      textPdf([["Rent 100"]]).toString("base64"),
      {
        viewer: worker("pdf-viewer-worker"),
        search: worker("pdf-search-worker"),
        pageText: worker("pdf-page-text-worker"),
      },
    );
    for (const [name, answer] of Object.entries(value ?? { error })) {
      say(`  ${name}: ${answer}`);
    }
    return (
      value !== undefined &&
      [value.glyphs, value.search, value.pageText].every(
        (answer) => !answer.includes("error"),
      )
    );
  },
  "P which PDF can be edited": async () => {
    const pages = (count) =>
      Array.from({ length: count }, (_, index) => [
        "Rent 100",
        `Page ${index + 1} of the schedule`,
      ]);
    const files = [
      ["one line", textPdf([["Rent 100"]])],
      ["five pages", textPdf(pages(5))],
      ["five pages again", textPdf(pages(5))],
    ];
    const green = [];
    for (const [index, [label, buffer]] of files.entries()) {
      const matter = await newMatter("pdf");
      const name = `Schedule ${index + 1}.pdf`;
      const { entityId } = await apiUploadDocx(
        api,
        matter.id,
        matter.filePropertyId,
        { name, mimeType: PDF_MIME_TYPE, buffer },
      );
      await clearNotes();
      await page.openMatter(matter);
      await page.openFile(name);
      await page.click("[data-text-layer] span", "Rent 100");
      const box = await until(
        "the box",
        async () => await page.see("[data-pdf-edit] textarea"),
        20_000,
      ).catch(() => undefined);
      await wait(1000);
      for (const told of await (await control("seen")).json()) {
        const { worker } = JSON.parse(told);
        if (worker !== undefined) {
          say(`  worker ${JSON.stringify(worker)}`);
        }
      }
      say(
        `${label}: box ${box !== undefined}, refused ${(await page.panelText()).includes("cannot be edited")}`,
      );
      if (box === undefined) {
        green.push(false);
        continue;
      }
      await safari.chord("\uE03D", "a");
      await safari.keys("Rent 200", "\uE007");
      await wait(8000);
      await page.closePanel();
      await wait(8000);
      const { versions, file } = await stored({ ...matter, entityId });
      const words = (await readPdfPages(file)).map(({ text }) => text.trim());
      say(`${label}: file ${versions} versions, page 1 "${words[0]}"`);
      green.push(words[0].includes("Rent 200"));
    }
    return green.every(Boolean);
  },
  "8 PDF in the panel, line cut while away": async () => {
    const matter = await newMatter("panel");
    const file = {
      name: PLAN,
      mimeType: PDF_MIME_TYPE,
      buffer: textPdf([["Rent 100"]]),
    };
    const { entityId } = await apiUploadDocx(
      api,
      matter.id,
      matter.filePropertyId,
      file,
    );
    const pdfText = async () => {
      const { versions, file: bytes } = await stored({ ...matter, entityId });
      const pages = await readPdfPages(bytes);
      const text = pages.map(({ text: words }) => words.trim()).join("|");
      say(`file ${versions} versions, "${text}"`);
      return text;
    };
    const layer = async () =>
      (await page.texts("[data-text-layer]")).replaceAll(/\s+/gu, " ").trim();
    await page.openMatter(matter);
    await page.openFile(PLAN);
    await page.click("[data-text-layer] span", "Rent 100");
    await until(
      "the box",
      async () => await page.see("[data-pdf-edit] textarea"),
    );
    await safari.chord("\uE03D", "a");
    await safari.keys("Rent 200", "\uE007");
    await wait(8000);
    say(`typed, shows "${await layer()}"`);
    const own = await safari.window();
    await safari.newTab();
    await wait(ASLEEP_MS);
    await line("cut");
    await safari.closeTab();
    await safari.toTab(own);
    await wait(13_000);
    const back = await layer();
    say(`back without a line, shows "${back}"`);
    await line("join");
    await wait(12_000);
    const after = await layer();
    say(`line there again, shows "${after}"`);
    await page.closePanel();
    await wait(10_000);
    return (
      back.includes("Rent 200") &&
      after.includes("Rent 200") &&
      (await pdfText()).includes("Rent 200")
    );
  },
};

const DISTS = { candidate: "apps/web/dist", second: "apps/web/dist-second" };
// Asks the app's own PDF workers of this build, as the app asks them.
const READ_PDF = `
  const bytes = () => Uint8Array.from(atob(args[0]), (letter) => letter.charCodeAt(0));
  const ask = (url, messages) => new Promise((resolve) => {
    const worker = new Worker(url, { type: "module" });
    const answers = [];
    const end = (last) => { clearTimeout(timer); worker.terminate(); resolve([...answers, ...last]); };
    const timer = setTimeout(() => end(["error: no answer in 15 s"]), 15000);
    worker.onerror = (event) => end(["error: " + event.message]);
    worker.onmessage = ({ data }) => {
      answers.push(JSON.stringify(data, (key, value) => ArrayBuffer.isView(value) ? value.length + " numbers" : value).slice(0, 300));
      if (answers.length === messages.length) { end([]); } else { worker.postMessage(messages[answers.length]); }
    };
    worker.postMessage(messages[0]);
  });
  const viewer = await ask(args[1].viewer, [
    { id: 1, file: 1, request: { op: "open", bytes: bytes() } },
    { id: 2, file: 1, request: { op: "lines", page: 0 } },
    { id: 3, file: 1, request: { op: "glyphs", page: 0 } },
  ]);
  const search = await ask(args[1].search, [{ bytes: bytes().buffer, pageSource: "document", requestId: 1, searchText: "Rent" }]);
  const pageText = await ask(args[1].pageText, [{ bytes: bytes().buffer, pageNumbers: [1] }]);
  return {
    "Symbol.dispose": typeof Symbol.dispose,
    open: viewer[0],
    lines: viewer[1] ?? "error: not asked",
    glyphs: viewer[2] ?? "error: not asked",
    search: search.join(" "),
    pageText: pageText.join(" "),
  };
`;

// Reading one pixel on a page without the app and without help.
const CANVAS = `
  const read = (size, options) => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext("2d", options);
      if (context === null) return "no context";
      context.fillStyle = "rgb(1 2 3)";
      context.fillRect(0, 0, size, size);
      return [...context.getImageData(0, 0, 1, 1).data].join(" ");
    } catch (error) {
      return error.name;
    }
  };
  const webgl = document.createElement("canvas").getContext("webgl") === null ? "none" : "there";
  return { onePixel: read(1), inMemory: read(1, { willReadFrequently: true }), large: read(300), largeInMemory: read(300, { willReadFrequently: true }), webgl };
`;
// The plain edits, the quick rows, then the two that sleep; a step names its
// own in ROWS. Each row runs on the release and on the build before it, with the same steps.
const ORDER = [
  "W",
  "2",
  "3",
  "S1",
  "S3",
  "S2",
  "6",
  "V",
  "4",
  "1",
  "8",
  "P",
  "R",
];
const BUILDS = (process.env.BUILDS ?? "candidate,second").split(",");
const wanted = process.env.ROWS?.split(",") ?? ORDER;
const results = [];
const runRow = async (number, build) => {
  const [name, row] = Object.entries(rows).find(([key]) =>
    key.startsWith(`${number} `),
  );
  await line(build);
  say(`${build}, row ${name} starts`);
  let result = "not ok";
  try {
    result = (await row(build)) ? "ok" : "not ok";
  } catch (error) {
    say(`row ${number} stopped: ${String(error.message).slice(0, 300)}`);
  }
  if (result !== "ok") {
    await tellPage(`${number}-${build}`);
  }
  say(
    `build ${JSON.stringify(await safari.evaluateAsync('return (await (await fetch("/version.json", { cache: "no-store" })).text()).slice(0, 200)').catch((error) => error.message))}`.slice(
      0,
      260,
    ),
  );
  await line("join");
  await screen(`row-${number}-${build}`);
  await safari.oneTab();
  say(`${build}, row ${number} ${result}`);
  results.push(`${build} row ${number} ${result}`);
};
try {
  say(`browser ${safari.capabilities.browserVersion}`);
  await signIn(page, PERSON, STATEMENT);
  say(
    `canvas without the app ${JSON.stringify(await safari.evaluate(CANVAS))}`,
  );
  for (const number of ORDER.filter((each) => wanted.includes(each))) {
    for (const build of BUILDS) {
      await runRow(number, build);
    }
  }
} finally {
  await safari.quit();
  await api.dispose();
}
say(results.join(", "));
process.exitCode = results.every(
  (result) => result.endsWith(" ok") && !result.endsWith("not ok"),
)
  ? 0
  : 1;
