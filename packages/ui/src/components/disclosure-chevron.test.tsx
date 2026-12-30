import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { Accordion, AccordionItem, AccordionTrigger } from "./accordion";
import { Disclosure } from "./disclosure";
import { DisclosureChevron } from "./disclosure-chevron";

const classesOf = (markup: string) =>
  new Set(/<svg[^>]*class="([^"]*)"/u.exec(markup)?.at(1)?.split(" "));

describe("DisclosureChevron", () => {
  test("points at the text's end while closed, in both reading directions", () => {
    const closed = classesOf(
      renderToStaticMarkup(<DisclosureChevron open={false} />),
    );
    expect(closed).toContain("lucide-chevron-right");
    expect(closed).toContain("rtl:-scale-x-100");
    expect(closed).not.toContain("rotate-90");
  });

  test("points down while open, without the mirror that would turn it up", () => {
    const open = classesOf(renderToStaticMarkup(<DisclosureChevron open />));
    expect(open).toContain("rotate-90");
    expect(open).not.toContain("rtl:-scale-x-100");
  });

  test("an accordion trigger marks itself with it", () => {
    const trigger = classesOf(
      renderToStaticMarkup(
        <Accordion>
          <AccordionItem value="parties">
            <AccordionTrigger>Parties</AccordionTrigger>
          </AccordionItem>
        </Accordion>,
      ),
    );
    expect(trigger).toContain("lucide-chevron-right");
    expect(trigger).toContain("in-data-panel-open:rotate-90");
  });

  test("a native disclosure marks itself with it", () => {
    const summary = classesOf(
      renderToStaticMarkup(<Disclosure label="Details">Reference</Disclosure>),
    );
    expect(summary).toContain("lucide-chevron-right");
    expect(summary).toContain("in-[details[open]&gt;summary]:rotate-90");
    expect(summary).toContain("rtl:in-[details[open]&gt;summary]:scale-x-100");
  });
});
