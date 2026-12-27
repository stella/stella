import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { AI_DISCLOSURES } from "@stll/api-contract/ai-disclosure";
import type { DecisionAnalysis } from "@stll/legal-ast/analysis";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { HeadnoteBlock, HeadnoteLead } =
  await import("@stll/decision-reader/headnote-block");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { loadLocaleMessages, supportedLanguages } =
  await import("@/i18n/i18n-store");
const { AnalysisLayers } =
  await import("@/features/case-law/components/case-viewer/analysis/analysis-layers");
const { HostAiLabel, ReaderAiLabel } =
  await import("@stll/decision-reader/reader-ai-label");

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const disclosure = messages.aiDisclosure.caseLaw;
const MODEL_HOLDING = "Model holding sentence.";
const COURT_ABSTRACT = "Court abstract.";
const COURT = "Nejvyšší soud";
const SOURCE = "court.example";

const Providers = ({
  children,
  catalogue = messages,
  locale = "en",
}: {
  children: ReactNode;
  catalogue?: typeof messages;
  locale?: string;
}) => (
  <IntlProvider locale={locale} messages={catalogue} timeZone="UTC">
    <FormattingProvider locale={locale} timeZone="UTC">
      <WebReaderPresentationProvider>{children}</WebReaderPresentationProvider>
    </FormattingProvider>
  </IntlProvider>
);

/** The disclosure is in the document only while its popover is open. */
const disclosureShown = () => screen.queryByText(disclosure) !== null;

describe("ReaderAiLabel", () => {
  test("is a button named by its visible words, closed until asked", () => {
    render(
      <Providers>
        <ReaderAiLabel
          context="caseLaw"
          label={messages.caseLaw.notesFilter.ai}
        />
      </Providers>,
    );

    const trigger = screen.getByRole("button", {
      name: messages.caseLaw.notesFilter.ai,
    });
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("type")).toBe("button");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    // Plain words: no icon stands in for them.
    expect(trigger.querySelector("svg")).toBeNull();
    expect(disclosureShown()).toBe(false);
  });

  test("a click opens the disclosure in a named dialog, Escape closes it", async () => {
    render(
      <Providers>
        <ReaderAiLabel
          context="caseLaw"
          label={messages.caseLaw.notesFilter.ai}
        />
      </Providers>,
    );
    const trigger = screen.getByRole("button", {
      name: messages.caseLaw.notesFilter.ai,
    });

    await act(async () => {
      fireEvent.click(trigger);
    });

    const dialog = await screen.findByRole("dialog", {
      name: messages.aiDisclosure.title,
    });
    expect(within(dialog).getByText(disclosure)).toBeDefined();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // Read out with the dialog, not only shown in it.
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).not.toBeNull();
    expect(
      document.querySelector(`[id="${describedBy ?? ""}"]`)?.textContent,
    ).toBe(disclosure);

    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    await waitFor(() => {
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    });
  });

  test("the keyboard reaches it and opens it without a pointer", async () => {
    render(
      <Providers>
        <ReaderAiLabel
          context="caseLaw"
          label={messages.caseLaw.notesFilter.ai}
        />
      </Providers>,
    );
    const trigger = screen.getByRole("button", {
      name: messages.caseLaw.notesFilter.ai,
    });

    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.tabIndex).toBe(0);

    // A native button turns Enter and Space into a click; focus alone leaves
    // the card closed.
    expect(disclosureShown()).toBe(false);

    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.click(trigger, { detail: 0 });
    });
    expect(await screen.findByText(disclosure)).toBeDefined();
  });

  test("every locale says it in its own words", async () => {
    for (const locale of supportedLanguages) {
      const catalogue = await loadLocaleMessages(locale);
      const sentence = catalogue.aiDisclosure.caseLaw;

      expect(sentence.trim().length).toBeGreaterThan(0);
      // The brand stays lowercase in every language.
      expect(sentence).toContain("stella");
      expect(sentence).not.toContain("Stella");
      if (locale !== "en") {
        expect(sentence).not.toBe(disclosure);
      }

      render(
        <Providers catalogue={catalogue} locale={locale}>
          <ReaderAiLabel
            context="caseLaw"
            label={catalogue.caseLaw.notesFilter.ai}
          />
        </Providers>,
      );
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: catalogue.caseLaw.notesFilter.ai,
          }),
        );
      });
      expect(await screen.findByText(sentence)).toBeDefined();
      cleanup();
    }
  });

  // The desktop words its card from its own table, the reader from the web's
  // catalogue; the bold line is one text.
  test("the desktop's card carries the reader's title in every locale", async () => {
    for (const locale of supportedLanguages) {
      const catalogue = await loadLocaleMessages(locale);
      render(
        <HostAiLabel context="billingDrafts" label="Draft" locale={locale} />,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Draft" }));
      });
      expect(
        await screen.findByRole("dialog", {
          name: catalogue.aiDisclosure.title,
        }),
      ).toBeDefined();
      cleanup();
    }
  });

  test("the English catalogue says exactly what agents are told", () => {
    expect(messages.aiDisclosure.caseLaw).toBe(AI_DISCLOSURES.caseLaw.text);
  });
});

describe("the AI mark at each place the reader marks generated text", () => {
  test("a model's headnote carries the mark, the court's does not", async () => {
    render(
      <Providers>
        <HeadnoteBlock
          content="beside-decision"
          defaultOpen={false}
          label={messages.caseLaw.viewer.legalSentence}
          origin={{ type: "ai" }}
        >
          {MODEL_HOLDING}
        </HeadnoteBlock>
        <HeadnoteBlock
          content="beside-decision"
          defaultOpen={false}
          label={messages.caseLaw.viewer.abstract}
          origin={{
            type: "court",
            chip: null,
            court: COURT,
            standing: "not-stated",
          }}
        >
          {COURT_ABSTRACT}
        </HeadnoteBlock>
      </Providers>,
    );

    const marks = screen.getAllByRole("button", { name: "written by AI" });
    expect(marks).toHaveLength(1);
    const [mark] = marks;
    // Beside the section's name, never inside its toggle: a control within a
    // disclosure trigger would be nested interactive content.
    expect(mark?.closest('[data-slot="collapsible-trigger"]')).toBeNull();
    const section = mark?.closest('[data-slot="collapsible"]');
    expect(section?.textContent).toContain(MODEL_HOLDING);
    expect(
      section?.querySelector('[data-slot="headnote-byline"]')?.textContent,
    ).toBe("Legal sentence, written by AI");
    // Announced before the text it describes, not after the whole section.
    const byline = mark?.closest('[data-slot="headnote-byline"]');
    expect(byline?.nextElementSibling?.textContent).toBe(MODEL_HOLDING);

    await act(async () => {
      if (mark !== undefined) {
        fireEvent.click(mark);
      }
    });
    expect(await screen.findByText(disclosure)).toBeDefined();
    // Asking what the mark means does not fold the section open.
    expect(
      section
        ?.querySelector('[data-slot="collapsible-trigger"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
  });

  for (const [how, press] of [
    [
      "resting the pointer",
      (words: HTMLElement) => {
        fireEvent.pointerEnter(words, { pointerType: "mouse" });
        fireEvent.mouseEnter(words);
        fireEvent.mouseMove(words);
      },
    ],
    [
      "Enter",
      (words: HTMLElement) => {
        words.focus();
        fireEvent.keyDown(words, { key: "Enter" });
        fireEvent.click(words, { detail: 0 });
      },
    ],
    [
      "a tap",
      (words: HTMLElement) => {
        fireEvent.pointerDown(words, { pointerType: "touch" });
        fireEvent.pointerUp(words, { pointerType: "touch" });
        fireEvent.click(words, { detail: 1 });
      },
    ],
  ] as const) {
    test(`${how} on the leading sentence's author says what the words are worth, then the official disclosure`, async () => {
      render(
        <Providers>
          <HeadnoteLead
            characters={MODEL_HOLDING.length}
            content="beside-decision"
            label={messages.caseLaw.viewer.legalSentence}
            origin={{ type: "ai" }}
          >
            {MODEL_HOLDING}
          </HeadnoteLead>
        </Providers>,
      );
      await act(async () => {
        press(screen.getByRole("button", { name: "written by AI" }));
      });
      const card = await screen.findByRole("dialog", {
        name: messages.caseLaw.viewer.aiWordsTitle,
      });
      const worth = within(card).getByText(
        messages.caseLaw.viewer.aiWordsDetail,
      );
      expect(worth.nextElementSibling?.textContent).toBe(disclosure);
    });
  }

  test("a court's section names its court in words, and the card says how the words reached the reader", async () => {
    render(
      <Providers>
        <HeadnoteBlock
          content="decision-document"
          defaultOpen
          label={messages.caseLaw.viewer.legalSentence}
          origin={{
            type: "court",
            chip: { abbreviation: "NS", tier: "supreme" },
            court: COURT,
            standing: "not-part-of-decision",
          }}
        >
          {COURT_ABSTRACT}
        </HeadnoteBlock>
      </Providers>,
    );
    const words = screen.getByRole("button", { name: `written by ${COURT}` });
    expect(
      words.closest('[data-slot="headnote-byline"]')?.textContent,
    ).toContain(`Legal sentence, written by ${COURT}`);

    await act(async () => {
      fireEvent.click(words);
    });
    const dialog = await screen.findByRole("dialog", {
      name: messages.caseLaw.viewer.courtWordsTitle,
    });
    expect(dialog.textContent).toContain(
      messages.caseLaw.viewer.courtWordsPublished.replace(
        "<bdi>{court}</bdi>",
        () => COURT,
      ),
    );
    expect(dialog.textContent).toContain(
      messages.caseLaw.viewer.courtWordsNotPart,
    );
    // No AI disclosure on the court's own words.
    expect(disclosureShown()).toBe(false);
  });

  for (const locale of supportedLanguages) {
    test(`a section nobody signs names its source and no author in ${locale}`, async () => {
      const catalogue = await loadLocaleMessages(locale);
      const { legalSentence } = catalogue.caseLaw.viewer;
      const view = render(
        <Providers catalogue={catalogue} locale={locale}>
          <HeadnoteBlock
            content="decision-document"
            defaultOpen
            label={legalSentence}
            origin={{ type: "not-stated", source: SOURCE }}
          >
            {COURT_ABSTRACT}
          </HeadnoteBlock>
        </Providers>,
      );
      const byline = view.container.querySelector(
        '[data-slot="headnote-byline"]',
      );
      expect(byline?.textContent).toStartWith(legalSentence);
      expect(
        Array.from(
          byline?.querySelectorAll("bdi") ?? [],
          (name) => name.textContent,
        ),
      ).toEqual([SOURCE]);
      expect(byline?.querySelector('[aria-haspopup="dialog"]')).toBeNull();
    });
  }

  for (const locale of supportedLanguages) {
    test(`a court's name keeps its own direction in the card in ${locale}`, async () => {
      const catalogue = await loadLocaleMessages(locale);
      const view = render(
        <Providers catalogue={catalogue} locale={locale}>
          <HeadnoteBlock
            content="beside-decision"
            defaultOpen
            label={catalogue.caseLaw.viewer.legalSentence}
            origin={{
              type: "court",
              chip: null,
              court: COURT,
              standing: "not-stated",
            }}
          >
            {COURT_ABSTRACT}
          </HeadnoteBlock>
        </Providers>,
      );
      const words = view.container.querySelector('[data-slot="court-label"]');
      await act(async () => {
        if (words !== null) {
          fireEvent.click(words);
        }
      });
      const dialog = await screen.findByRole("dialog", {
        name: catalogue.caseLaw.viewer.courtWordsTitle,
      });
      expect(
        Array.from(dialog.querySelectorAll("bdi"), (name) => name.textContent),
      ).toEqual([COURT]);
      // Said only where the court itself says it.
      expect(dialog.textContent).not.toContain(
        catalogue.caseLaw.viewer.courtWordsNotPart,
      );
    });
  }

  test("each layer in the margin carries the mark under its own name", async () => {
    const analysis = {
      version: 4,
      generatedAt: "2026-02-01T00:00:00.000Z",
      model: "test-model",
      inputFingerprint: "fingerprint-1",
      tree: [],
      holding: {
        spans: [{ text: "Model holding sentence.", anchors: [] }],
        language: "cs",
      },
      abstract: {
        spans: [{ text: "Model abstract sentence.", anchors: [] }],
        language: "cs",
      },
      topics: ["Limitation periods"],
      significance: {
        text: "Later courts followed it.",
        language: "en",
        graphFingerprint: "cited",
        generatedAt: "2026-02-01T00:00:00.000Z",
        model: "test-model",
        promptVersion: 1,
      },
    } satisfies DecisionAnalysis;
    render(
      <Providers>
        <AnalysisLayers analysis={analysis} citedLater />
      </Providers>,
    );

    const name = messages.caseLaw.analysis.aiLayer.replace(
      "{layer}",
      () => messages.caseLaw.analysis.treatment,
    );
    const mark = screen.getByRole("button", { name });
    expect(mark.closest("h3")).not.toBeNull();

    await act(async () => {
      fireEvent.click(mark);
    });
    expect(await screen.findByText(disclosure)).toBeDefined();
  });
});
