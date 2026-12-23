import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { CitationStyleSelect } = await import("./citation-style-select");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const texts = messages.settings.organization.citationStyle;

const show = (style: ReleasedCitationStyleId) => {
  const picked: ReleasedCitationStyleId[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <CitationStyleSelect
        disabled={false}
        disabledReason=""
        onChange={(next) => picked.push(next)}
        style={style}
      />
    </IntlProvider>,
  );
  fireEvent.click(screen.getByRole("combobox"));
  return picked;
};

test("the select offers the released styles and nothing else", async () => {
  show("oscola");
  await screen.findByRole("option", {
    name: (name) => name.includes(texts.styles.cz),
  });
  expect(screen.getAllByRole("option")).toHaveLength(
    RELEASED_CITATION_STYLE_IDS.length,
  );
  for (const style of RELEASED_CITATION_STYLE_IDS) {
    // Under each name, an invented book cited in that style.
    expect(
      screen.getByRole("option", {
        name: (name) => name.includes(texts.styles[style]),
      }).textContent,
    ).toContain("Fiktivní smlouva");
  }
});

test("picking the style already shown stores nothing", async () => {
  const picked = show("cz");
  fireEvent.click(
    await screen.findByRole("option", {
      name: (name) => name.includes(texts.styles.cz),
    }),
  );
  expect(picked).toEqual([]);
});
