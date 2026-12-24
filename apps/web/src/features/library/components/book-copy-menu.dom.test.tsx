import { useRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { CopiedPassage } from "@/features/library/components/book-copy-menu";

import { createWebTestEnvironment } from "../../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/library" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { useSelectionCopyControl } = await import("@/components/copy-control");
const { BookCopyMenu, bookCopyText } = await import("./book-copy-menu");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

// An invented book.
const PASSAGE: CopiedPassage = {
  book: {
    work: {
      title: "Fiktivní smlouva",
      contributors: [
        {
          role: "author",
          name: { type: "person", family: "Smyšlená", given: "Jana" },
        },
      ],
      jurisdiction: "CZE",
      language: "cs",
    },
    edition: {
      editionLabel: null,
      publicationYear: 2024,
      publisher: "Nakladatelství Příklad",
      publicationPlace: "Praha",
    },
  },
  pages: { type: "printed", range: { first: "112", last: "112" } },
  quote: "Slovo z knihy.",
  style: "cz",
};

const Bar = ({ passage: initial }: { passage: CopiedPassage }) => {
  const [passage, setPassage] = useState(initial);
  const barRef = useRef<HTMLDivElement>(null);
  const copy = useSelectionCopyControl({
    ownsSelection: () => false,
    rootRef: barRef,
  });
  return (
    <div ref={barRef}>
      <BookCopyMenu
        barRef={barRef}
        copy={copy}
        onChooseStyle={(style) => setPassage({ ...passage, style })}
        passage={passage}
      />
    </div>
  );
};

const show = (passage: CopiedPassage) => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write: async (items: ClipboardItem[]) => {
        for (const item of items) {
          copied.push(await (await item.getType("text/plain")).text());
        }
      },
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <Bar passage={passage} />
    </IntlProvider>,
  );
  return { copied, view };
};

test("Copy copies the words of a book with its citation", async () => {
  const { copied, view } = show(PASSAGE);
  fireEvent.click(view.getByRole("button", { name: "Copy" }));
  await view.findAllByText("Copied");
  expect(copied).toEqual([bookCopyText(PASSAGE, "quoteWithCitation").plain]);
  expect(copied.at(0)).toStartWith("„Slovo z knihy.“ SMYŠLENÁ");
});

test("the chevron opens the formats, copies nothing, and Escape closes them", () => {
  const { copied, view } = show(PASSAGE);
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  expect(view.getByRole("button", { name: "Citation only" })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(view.queryByRole("button", { name: "Citation only" })).toBeNull();
  expect(copied).toEqual([]);
});

test("Escape under an open dialog leaves the formats open", () => {
  const { view } = show(PASSAGE);
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  const dialog = document.createElement("div");
  dialog.dataset["slot"] = "dialog-popup";
  dialog.dataset["open"] = "";
  document.body.append(dialog);
  try {
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(view.getByRole("button", { name: "Citation only" })).toBeTruthy();
  } finally {
    dialog.remove();
  }
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(view.queryByRole("button", { name: "Citation only" })).toBeNull();
});

test.each([
  { mode: "citationOnly", passage: { ...PASSAGE, quote: "" } },
  { mode: "textOnly", passage: { ...PASSAGE, style: null } },
] as const)(
  "one format alone ($mode) is copied at once, without a chevron",
  async ({ mode, passage }) => {
    const { copied, view } = show(passage);
    expect(view.queryByRole("button", { name: "Copy formats" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Copy" }));
    await view.findAllByText("Copied");
    expect(copied).toEqual([bookCopyText(passage, mode).plain]);
  },
);

test("a style picked in the menu changes the preview at once and what Copy writes", async () => {
  const { copied, view } = show(PASSAGE);
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  const line = view.getByRole("button", { name: /^Citation style: Czech/u });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(line);
  expect(line.getAttribute("aria-expanded")).toBe("true");
  // A press must not take the focus, which would drop the selected words.
  const oscola = view.getByRole("button", { name: "British style (OSCOLA)" });
  expect(fireEvent.mouseDown(oscola)).toBe(false);
  oscola.focus();
  fireEvent.click(oscola);

  const cited = bookCopyText(
    { ...PASSAGE, style: "oscola" },
    "quoteWithCitation",
  );
  expect(
    view.queryByRole("button", { name: "British style (OSCOLA)" }),
  ).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe(
    "Citation style: British style (OSCOLA)",
  );
  expect(document.body.textContent).toContain(cited.plain);
  fireEvent.click(view.getByRole("button", { name: "Copy" }));
  await view.findAllByText("Copied");
  expect(copied).toEqual([cited.plain]);
});
