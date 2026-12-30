import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { hasHtmlTags } from "@stll/html/stray-marks";
import { assertProperty } from "@stll/property-testing";

import { plDecisionText } from "./pl-courts";
import { readPlainText, stripHtml } from "./strip-html";

test("HTML text decodes one complete layer of named and numeric references", () => {
  for (const [encoded, text] of Object.entries({
    "&sect;": "§",
    "&times;": "×",
    "&#189;": "½",
    "&#xBD;": "½",
    "&frac12;": "½",
    "&ccaron;": "č",
    "&NotEqualTilde;": "≂̸",
    "&amp;lt;": "&lt;",
    "&unknown;": "&unknown;",
    "&sect": "&sect",
  })) {
    expect(stripHtml({ html: `<p>842 ${encoded} 1</p>` })).toBe(
      `842 ${text} 1`,
    );
  }
});

for (const text of [
  "věk < 18 let a > 5 let",
  "<<Slovo druhé slovo>> dál",
  "pojem <obnova>, jak jej",
  "<neuvedeno>",
  "a < b a c > d",
  "konec <",
  "<<b>tučně</b>",
]) {
  const encoded = text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  test(`HTML preserves printed signs in ${text}`, () => {
    expect(stripHtml({ html: text })).toBe(
      text === "<<b>tučně</b>" ? "<tučně" : text,
    );
    expect(stripHtml({ html: encoded })).toBe(text);
  });
  test(`plain text preserves ${text}`, () => {
    expect(readPlainText(text)).toBe(text);
    expect(readPlainText(encoded)).toBe(text);
    expect(plDecisionText(encoded)).toBe(text);
    expect(plDecisionText(text)).toBe(
      text === "<<b>tučně</b>" ? "<tučně" : text,
    );
  });
}

test("plain text decodes references once and keeps literal and decoded brackets", () => {
  const text = "&amp; &lt;5 <5 mg &lt;b&gt; &amp;lt;";
  expect(readPlainText(text)).toBe("& <5 <5 mg <b> &lt;");
  expect(plDecisionText(text)).toBe("& <5 <5 mg <b> &lt;");
});

test("a comment ends at either of its closing marks", () => {
  expect(stripHtml({ html: "A<!--x--!>B<!--y-->C" })).toBe("ABC");
});

for (const text of ["pozn. <! platí > dál", "pozn. <? platí > dál"]) {
  test(`${text} holds no markup`, () => {
    expect(stripHtml({ html: text })).toBe(text);
    expect(plDecisionText(text)).toBe(text);
  });
}

test("a comment alone does not make plain text a page", () => {
  expect(hasHtmlTags("první\ndruhá <!-- pozn. --> řádka")).toBe(false);
  expect(hasHtmlTags("první</p>")).toBe(false);
  expect(hasHtmlTags("první <P class='a'>druhá")).toBe(true);
});

test("drawings and formulas leave no element names behind", () => {
  expect(
    stripHtml({
      html: 'A<svg><g><path d="M0 0"/><use/></g></svg>B<math><mrow><mi>x</mi></mrow></math>',
    }),
  ).toBe("ABx");
});

test("HTML consumes complete comments and qualified elements", () => {
  expect(
    stripHtml({ html: "a<!-- a > b -->b<o:p>c</o:p><?print?><!doctype html>" }),
  ).toBe("abc");
  expect(stripHtml({ html: "a<!-- unfinished >b<script <x>c<b" })).toBe(
    "abc<b",
  );
  expect(stripHtml({ html: "<bigger>word</bigger><B/>" })).toBe(
    "<bigger>word</bigger>",
  );
});

for (const seed of [1, 2, 3]) {
  const title = `printed words and signs keep their order outside markup (seed ${seed})`;
  test(title, async () => {
    const word = fc.stringMatching(/^[a-zA-Z]{1,14}$/u);
    const printed = fc.oneof(
      word,
      fc.constantFrom("<<Slovo>>", "<", ">", "≤", "<obnova>", "a < b", "§"),
    );
    const token = fc.oneof(
      printed.map((text) => ({ text, html: text })),
      fc
        .constantFrom(
          "<b>",
          "</b>",
          "<span lang='cs'>",
          "<w:t>",
          "<!-- a > b -->",
        )
        .map((html) => ({ text: "", html })),
    );
    await assertProperty(
      title,
      fc.property(fc.array(token, { minLength: 1, maxLength: 60 }), (parts) => {
        const html = parts.map((part) => part.html).join(" ");
        expect(stripHtml({ html })).toBe(
          parts
            .map((part) => part.text)
            .join(" ")
            .trim(),
        );
      }),
      { seed, numRuns: 150 },
    );
  });
}
