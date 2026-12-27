import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { DecisionAnalysis } from "@stll/legal-ast/analysis";
import type { Block } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import english from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "https://app.example.test/law" });
const { cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AiHeadnotes } = await import("./ai-headnotes");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const blocks = [
  {
    id: "unnumbered",
    anchorId: "p-1",
    type: "paragraph",
    inlines: [],
    plainText: "Introduction",
  },
  {
    id: "nine",
    anchorId: "p-2",
    type: "paragraph",
    number: 9,
    inlines: [],
    plainText: "Start",
  },
  {
    id: "twelve",
    anchorId: "p-3",
    type: "paragraph",
    number: 12,
    inlines: [],
    plainText: "End",
  },
  {
    id: "fifty-seven",
    anchorId: "p-4",
    type: "paragraph",
    number: 57,
    inlines: [],
    plainText: "Holding",
  },
] satisfies Block[];

const analysis = {
  version: 4,
  generatedAt: "2026-10-18T00:00:00Z",
  model: "fixture-model",
  inputFingerprint: "fixture-document",
  tree: [],
  holding: {
    spans: [
      {
        text: "The agreement is invalid",
        anchors: [
          { startAnchorId: "p-4", endAnchorId: "p-4" },
          { startAnchorId: "p-2", endAnchorId: "p-3" },
          { startAnchorId: "p-4", endAnchorId: "p-4" },
          { startAnchorId: "p-1", endAnchorId: "p-1" },
        ],
      },
      { text: ", so the claim fails.", anchors: [] },
    ],
    language: "en",
  },
  abstract: {
    spans: [
      {
        text: "The parties signed an agreement ",
        anchors: [{ startAnchorId: "p-2", endAnchorId: "p-2" }],
      },
      {
        text: "that the court held invalid.",
        anchors: [{ startAnchorId: "p-4", endAnchorId: "p-4" }],
      },
    ],
    language: "en",
  },
  topics: [],
} satisfies DecisionAnalysis;

/** The passage a citation button sits in, read as one string. */
const passageOf = (button: HTMLElement): string | null | undefined =>
  button.closest("p")?.textContent;

test("holding cites sorted source paragraphs inline with numbered and position labels", () => {
  const jumps: string[] = [];
  const view = render(
    <IntlProvider locale="en" messages={english} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          <AiHeadnotes
            placement="lead"
            analysis={analysis}
            blocks={blocks}
            language="en"
            onAnchorClick={(startAnchorId, endAnchorId) => {
              jumps.push(startAnchorId);
              const start = blocks.findIndex(
                (block) => block.anchorId === startAnchorId,
              );
              const end = blocks.findIndex(
                (block) => block.anchorId === endAnchorId,
              );
              for (const block of blocks.slice(start, end + 1)) {
                const element = view.container.querySelector<HTMLElement>(
                  `[data-anchor="${block.anchorId}"]`,
                );
                if (element) {
                  element.dataset["highlight"] = "";
                }
              }
            }}
          />
        </WebReaderPresentationProvider>
      </FormattingProvider>
      {blocks.map((block) => (
        <p data-anchor={block.anchorId} key={block.anchorId} />
      ))}
    </IntlProvider>,
  );

  const holdingCitation = view.getByRole("button", {
    name: "Paragraph without a number",
  });
  // The claim's citations sit where the claim ends, inside the sentence.
  expect(passageOf(holdingCitation)).toBe(
    "The agreement is invalid [¶] [9]-[12] [57], so the claim fails.",
  );
  const holding = holdingCitation.closest("p");
  expect(view.queryByText("Go to paragraph")).toBeNull();
  expect(within(holding!).getAllByRole("button")).toHaveLength(3);
  expect(
    within(holding!).getByRole("button", { name: "Paragraph 57" }).textContent,
  ).toBe("[57]");
  expect(view.getByRole("button", { name: "Paragraph 9–12" }).textContent).toBe(
    "[9]-[12]",
  );
  expect(holdingCitation.textContent).toBe("[¶]");

  fireEvent.click(view.getByRole("button", { name: "Paragraph 9–12" }));
  expect(jumps).toEqual(["p-2"]);
  expect(
    view.container.querySelector<HTMLElement>('[data-anchor="p-2"]')?.dataset[
      "highlight"
    ],
  ).toBe("");
  expect(
    view.container.querySelector<HTMLElement>('[data-anchor="p-3"]')?.dataset[
      "highlight"
    ],
  ).toBe("");
  expect(
    view.container.querySelector<HTMLElement>('[data-anchor="p-4"]')?.dataset[
      "highlight"
    ],
  ).toBeUndefined();
});

test("the model's sentence is set by its length and keeps a section sign with its number", () => {
  const cited = "Liability under § 159 lasts. ";
  const leadOf = (sentence: string) => {
    const view = render(
      <IntlProvider locale="en" messages={english} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <WebReaderPresentationProvider>
            <AiHeadnotes
              placement="lead"
              analysis={{
                ...analysis,
                holding: {
                  spans: [{ text: sentence, anchors: [] }],
                  language: "en",
                },
              }}
              blocks={blocks}
              language="en"
              onAnchorClick={() => undefined}
            />
          </WebReaderPresentationProvider>
        </FormattingProvider>
      </IntlProvider>,
    );
    const lead = view.container.querySelector<HTMLElement>(
      '[data-slot="headnote-lead-text"]',
    );
    const result = {
      kept: lead?.querySelector(".whitespace-nowrap")?.textContent,
      size: lead?.dataset["size"],
      text: lead?.textContent,
    };
    view.unmount();
    return result;
  };
  const short = cited.trim();
  const long = cited.repeat(12).trim();
  expect(leadOf(short)).toEqual({ kept: "§ 159", size: "large", text: short });
  expect(leadOf(long)).toEqual({ kept: "§ 159", size: "reading", text: long });
});

test("paragraph references use the configured numbering system", () => {
  const view = render(
    <IntlProvider locale="en" messages={english} timeZone="UTC">
      <FormattingProvider locale="ar-u-nu-arab" timeZone="UTC">
        <WebReaderPresentationProvider>
          <AiHeadnotes
            placement="lead"
            analysis={analysis}
            blocks={blocks}
            language="en"
            onAnchorClick={() => undefined}
          />
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

  expect(
    view.getAllByRole("button", { name: "Paragraph ٥٧" }).at(0)?.textContent,
  ).toBe("[٥٧]");
  expect(view.getByRole("button", { name: "Paragraph ٩–١٢" }).textContent).toBe(
    "[٩]-[١٢]",
  );
  expect(
    view.getByRole("button", { name: "Paragraph without a number" })
      .textContent,
  ).toBe("[¶]");
});

test("the abstract cites each claim, after its last word and before the space", () => {
  const view = render(
    <IntlProvider locale="en" messages={english} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          <AiHeadnotes
            placement="lead"
            analysis={analysis}
            blocks={blocks}
            language="en"
            onAnchorClick={() => undefined}
          />
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

  fireEvent.click(
    view.getByRole("button", {
      name: `${english.caseLaw.viewer.abstract} written by AI`,
    }),
  );
  expect(passageOf(view.getByRole("button", { name: "Paragraph 9" }))).toBe(
    "The parties signed an agreement [9] that the court held invalid. [57]",
  );
});

test("a range listed twice around another range from the same start shows once", () => {
  const interleaved = {
    ...analysis,
    holding: {
      ...analysis.holding,
      spans: [
        {
          text: "The agreement is invalid.",
          anchors: [
            { startAnchorId: "p-2", endAnchorId: "p-3" },
            { startAnchorId: "p-2", endAnchorId: "p-4" },
            { startAnchorId: "p-2", endAnchorId: "p-3" },
          ],
        },
      ],
    },
  } satisfies DecisionAnalysis;
  const view = render(
    <IntlProvider locale="en" messages={english} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          <AiHeadnotes
            placement="lead"
            analysis={interleaved}
            blocks={blocks}
            language="en"
            onAnchorClick={() => undefined}
          />
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

  expect(passageOf(view.getByRole("button", { name: "Paragraph 9–57" }))).toBe(
    "The agreement is invalid. [9]-[12] [9]-[57]",
  );
});
