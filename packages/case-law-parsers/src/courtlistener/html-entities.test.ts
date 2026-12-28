import { expect, test } from "bun:test";

import { COURTLISTENER_HTML_PARSERS, parseHeadmatter } from "./html";
import { createTextBudget } from "./outcome";

for (const [field, parse] of Object.entries({
  ...COURTLISTENER_HTML_PARSERS,
  headmatter: parseHeadmatter,
})) {
  test(`${field} preserves incomplete references in published text`, () => {
    for (const [name, decoded] of [
      ["reg", "®"],
      ["copy", "©"],
      ["amp", "&"],
      ["not", "¬"],
    ] as const) {
      const read = parse({
        budget: createTextBudget(),
        prefix: "o1",
        rowType: "020lead",
        text: `<p>The printed clause A&${name}ister lists &${name} and &${name};.</p>`,
      });
      expect(read.status).toBe("parsed");
      if (read.status === "parsed") {
        expect(
          read.text.units.flatMap((unit) =>
            unit.blocks.map((block) => block.plainText),
          ),
        ).toEqual([
          `The printed clause A&${name}ister lists &${name} and ${decoded}.`,
        ]);
      }
    }
  });
}
