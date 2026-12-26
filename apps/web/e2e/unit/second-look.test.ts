import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  formatSecondLook,
  readSecondLook,
  secondLookLines,
} from "../agent/second-look";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const LONG = 13;
const NOTHING = { capitals: [], longLists: [], repeated: [] };

const look = (html: string) => {
  // safe-html: the fixtures written out in this file
  document.body.innerHTML = html;
  return readSecondLook(LONG);
};

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => `<li>Row ${index}</li>`).join("");

describe("readSecondLook", () => {
  test("finds words said twice in the main content", () => {
    const { repeated } = look(`
      <aside><p>Billing</p></aside>
      <main><h1>Billing</h1><section><p> Billing </p><p>Plan</p></section></main>`);
    expect(repeated).toEqual([{ count: 2, text: "Billing" }]);
  });

  test.each([
    ["cells", "<table><tr><td>Draft</td><td>Draft</td></tr></table>"],
    ["rows", "<ul><li>Draft</li><li>Draft</li></ul>"],
    ["buttons", "<button>Remove</button><button><b>Remove</b></button>"],
    ["navigation", "<h1>Members</h1><nav><span>Members</span></nav>"],
    ["names", '<bdi>Jana Nová</bdi><p dir="auto">Jana Nová</p>'],
    ["dates", "<p>12 May 2026</p><p>12 May 2026</p>"],
    ["hidden text", '<p>Saved</p><p style="display: none">Saved</p>'],
    ["screen reader text", '<p>Saved</p><p style="width: 1px">Saved</p>'],
  ])("leaves %s alone", (_, html) => {
    expect(look(`<main>${html}</main>`)).toEqual(NOTHING);
  });

  test("finds capitals the stylesheet draws, not capitals written", () => {
    const { capitals } = look(`
      <nav><p style="text-transform: uppercase">Account</p></nav>
      <main><p>PDF</p><p style="text-transform: uppercase">DOCX</p></main>`);
    expect(capitals).toEqual(["Account"]);
  });

  test("finds a long list without a cap or paging", () => {
    expect(look(`<main><ul>${rows(LONG)}</ul></main>`).longLists).toEqual([
      { firstRow: "Row 0", rows: LONG },
    ]);
  });

  test.each([
    ["short", `<ul>${rows(LONG - 1)}</ul>`],
    [
      "opened",
      `<ul>${rows(LONG)}<li><button aria-expanded="true">Show less</button></li></ul>`,
    ],
    ["paged", `<ul>${rows(LONG)}</ul><nav data-slot="pagination"></nav>`],
    ["menu", `<nav><ul>${rows(LONG)}</ul></nav>`],
  ])("leaves a list alone: %s", (_, html) => {
    expect(look(`<main>${html}</main>`).longLists).toEqual([]);
  });
});

describe("formatSecondLook", () => {
  test("prints nothing when nothing was found", () => {
    expect(formatSecondLook(NOTHING)).toEqual([]);
  });

  test("names what was found, under the picture's label", () => {
    expect(
      formatSecondLook(
        {
          capitals: ["Account"],
          longLists: [{ firstRow: "Row 0", rows: LONG }],
          repeated: [{ count: 2, text: "Billing" }],
        },
        "settings",
      ).join("\n"),
    ).toBe(`
### Worth a second look: settings

- Said more than once:
  - "Billing", 2 times
- Drawn in capitals:
  - "Account"
- Long list with no cap or paging:
  - 13 rows, starting with "Row 0"`);
  });

  test("a page that cannot be read does not fail the run", async () => {
    const lines = await secondLookLines({
      evaluate: async () => await Promise.reject(new TypeError("closed")),
    });
    expect(lines.join("")).toContain("Second look not taken");
  });
});
