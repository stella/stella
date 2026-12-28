import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

const { cleanup, render } = await import("@testing-library/react");
const { CourtName } = await import("@stll/decision-reader/court-name");
const { LawCourtCrumb } = await import("./-law-crumb-row");

const COURT = "Nejvyšší správní soud";
const CASE_NUMBER = "10 As 124/2025";
const NAME_WIDTH = 160;
const NUMBER_WIDTH = 100;

const original = {
  client: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
  scroll: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth"),
  rect: HTMLElement.prototype.getBoundingClientRect,
};

afterEach(() => {
  cleanup();
  if (original.client === undefined) {
    Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  } else {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientWidth",
      original.client,
    );
  }
  if (original.scroll === undefined) {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollWidth");
  } else {
    Object.defineProperty(
      HTMLElement.prototype,
      "scrollWidth",
      original.scroll,
    );
  }
  HTMLElement.prototype.getBoundingClientRect = original.rect;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** A trail of the given width, holding the court and a case number. */
const mount = (trail: number, abbreviation: string | null) => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.tagName === "OL" ? trail : 20;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get: () => NAME_WIDTH,
  });
  HTMLElement.prototype.getBoundingClientRect = function () {
    const number = this.matches("[data-law-crumb-part]");
    return new DOMRect(0, 0, number ? NUMBER_WIDTH : 0, 0);
  };
  const { container, getByRole } = render(
    <ol>
      <LawCourtCrumb
        className=""
        namedBy={abbreviation === null ? "name" : "badge"}
      >
        <a href="/law">
          <CourtName abbreviation={abbreviation} court={COURT} />
        </a>
      </LawCourtCrumb>
      <li>
        <span data-law-crumb-part="number">{CASE_NUMBER}</span>
      </li>
    </ol>,
  );
  return {
    classes: [
      ...(container.querySelector('[data-slot="breadcrumb-item"]')?.classList ??
        []),
    ],
    link: getByRole("link"),
  };
};

const hidesName = (classes: readonly string[]) =>
  classes.some((name) => name.endsWith(":opacity-0"));

test("beside its badge a court's name stands whole or leaves, never cut", () => {
  const roomy = mount(400, "NSS");
  expect(hidesName(roomy.classes)).toBe(false);
  expect(roomy.classes).toContain("shrink-0");
  cleanup();

  const narrow = mount(200, "NSS");
  expect(hidesName(narrow.classes)).toBe(true);
  expect(narrow.classes).toContain("shrink-0");
  // The badge alone is no name: the link still carries the court's.
  expect(narrow.link.textContent).toContain(COURT);
});

test("a court without a short form keeps its name, cut if it must be", () => {
  const { classes } = mount(200, null);
  expect(hidesName(classes)).toBe(false);
  expect(classes).toContain("min-w-20");
});
