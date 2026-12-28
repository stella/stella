import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { useCopyControl } = await import("@/components/copy-control");
const { CitationCopyOptions, citedQuoteText } =
  await import("./citation-copy-options");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const CITED = {
  citation: [
    { text: "Smyšlená, J. ", style: "plain" },
    { text: "Fiktivní smlouva", style: "italic" },
    { text: ", 2024", style: "plain" },
  ],
  marks: { open: "„", close: "“" },
  quote: "slovo",
} as const;

const Options = () => (
  <CitationCopyOptions
    {...CITED}
    control={useCopyControl({ confirmation: "in-place" })}
    onCopied={() => undefined}
  />
);

test.each(READER_COPY_MODES)(
  "%s previews and copies the title in italics where it cites it",
  async (mode) => {
    const copied: { html: string; plain: string }[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async ([item]: ClipboardItem[]) => {
          if (item !== undefined) {
            copied.push({
              html: await (await item.getType("text/html")).text(),
              plain: await (await item.getType("text/plain")).text(),
            });
          }
        },
      },
    });
    const view = render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Options />
      </IntlProvider>,
    );
    const option = view.getByRole("button", {
      name: messages.legalReader.copyMenu[mode],
    });
    fireEvent.mouseEnter(option);
    const inItalics = [...view.container.querySelectorAll("em")].map(
      ({ textContent }) => textContent,
    );
    expect(inItalics.includes("Fiktivní smlouva")).toBe(mode !== "textOnly");
    fireEvent.click(option);
    await waitFor(() => expect(copied).toHaveLength(1));
    const { html, plain } = citedQuoteText(CITED, mode);
    expect(copied).toEqual([{ html, plain }]);
  },
);
