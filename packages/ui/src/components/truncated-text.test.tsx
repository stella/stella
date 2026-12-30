import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { BidiText } from "./bidi-text";
import { TaskName } from "./task-name";
import { isTextOverflowing, TruncatedText } from "./truncated-text";

const box = (scroll: [number, number], client: [number, number]) => ({
  clientHeight: client[1],
  clientWidth: client[0],
  scrollHeight: scroll[1],
  scrollWidth: scroll[0],
});

describe("TruncatedText", () => {
  test("renders the full text on one truncated line, with no hint yet", () => {
    const markup = renderToStaticMarkup(
      <TruncatedText>Smlouva o dílo č. 2026/118</TruncatedText>,
    );

    expect(markup).toStartWith("<span");
    expect(markup).toContain('data-slot="truncated-text"');
    expect(markup).toContain("truncate");
    // Capped at its container even where a parent does not stretch it.
    expect(markup).toContain("max-w-full");
    expect(markup).toContain("Smlouva o dílo č. 2026/118");
    expect(markup).not.toContain('data-slot="tooltip-popup"');
    expect(markup).not.toContain('data-slot="popover-popup"');
    expect(markup).not.toContain("title=");
    expect(markup.match(/Smlouva o dílo/gu)).toHaveLength(1);
  });

  test("keeps the caller's placement and attributes", () => {
    const markup = renderToStaticMarkup(
      <TruncatedText className="max-w-48" dir="auto">
        Rozsudek
      </TruncatedText>,
    );

    expect(markup).toContain("max-w-48");
    expect(markup).toContain('dir="auto"');
  });

  test("clamps to several lines", () => {
    const markup = renderToStaticMarkup(
      <TruncatedText lines={2}>A long description</TruncatedText>,
    );

    expect(markup).toContain("line-clamp-2");
    expect(markup).toContain("max-w-full");
    expect(markup).not.toContain(" truncate");
  });

  test("stays contained without a hint where the caller shows the text", () => {
    const markup = renderToStaticMarkup(
      <TruncatedText hint={false} lines={8}>
        A long description
      </TruncatedText>,
    );

    expect(markup).toContain("line-clamp-8");
    expect(markup).toContain("max-w-full");
    expect(markup).toContain('data-slot="truncated-text"');
  });

  test("lets the text take every line it needs, still contained", () => {
    const markup = renderToStaticMarkup(
      <TruncatedText lines="none">An expanded description</TruncatedText>,
    );

    expect(markup).toContain("max-w-full");
    expect(markup).not.toContain("line-clamp");
    expect(markup).not.toContain(" truncate");
  });

  test("marks a lone value, not a value inside a sentence", () => {
    const marker = "data-lone-value";
    const value = <bdi>Matter title</bdi>;

    expect(
      renderToStaticMarkup(<TruncatedText>{value}</TruncatedText>),
    ).toContain(marker);
    expect(
      renderToStaticMarkup(<TruncatedText>Close {value}</TruncatedText>),
    ).not.toContain(marker);
    expect(
      renderToStaticMarkup(
        <TruncatedText>
          <>Close {value}</>
        </TruncatedText>,
      ),
    ).not.toContain(marker);
    expect("rendersLoneBdi" in TaskName).toBe(true);
    expect(
      renderToStaticMarkup(
        <TruncatedText>
          <BidiText>Matter title</BidiText>
        </TruncatedText>,
      ),
    ).toContain(marker);
    // The rule reads a `bdi`, so another element is not marked.
    expect(
      renderToStaticMarkup(
        <TruncatedText>
          <BidiText as="span">Matter title</BidiText>
        </TruncatedText>,
      ),
    ).not.toContain(marker);
    const Sentence = () => <>Close {value}</>;
    expect(
      renderToStaticMarkup(
        <TruncatedText>
          <Sentence />
        </TruncatedText>,
      ),
    ).not.toContain(marker);
  });

  test("renders through another element", () => {
    const markup = renderToStaticMarkup(
      <TruncatedText render={<p />}>Matter title</TruncatedText>,
    );

    expect(markup).toStartWith("<p");
    expect(markup).toContain("Matter title");
  });

  test("counts text as cut only when it overflows its box", () => {
    expect(isTextOverflowing(null)).toBe(false);
    expect(isTextOverflowing(box([120, 20], [120, 20]))).toBe(false);
    expect(isTextOverflowing(box([240, 20], [120, 20]))).toBe(true);
    expect(isTextOverflowing(box([120, 60], [120, 40]))).toBe(true);
  });
});
