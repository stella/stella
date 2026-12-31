import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { READER_TEXT_SCALES } from "@stll/decision-reader/reader-text-scale.logic";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PresentationPrefsProvider } =
  await import("@/lib/account/presentation-prefs/provider");
const { usePresentationPrefs } =
  await import("@/lib/account/presentation-prefs/provider");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { createTestPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync.test-fixtures");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ReaderTextMenu } = await import("./reader-text-menu");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** What is saved, which is what the reader and the next visit read. */
const SavedScale = () => {
  const { prefs } = usePresentationPrefs();
  return <output>{prefs.readerTextScale}</output>;
};

const mount = async (readerTextScale: (typeof READER_TEXT_SCALES)[number]) => {
  render(
    <PresentationPrefsProvider
      initialPrefs={{ ...defaultPresentationPrefs, readerTextScale }}
      sync={createTestPresentationPrefsSync()}
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <ReaderTextMenu />
            <SavedScale />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </PresentationPrefsProvider>,
  );
  const trigger = screen.getByRole("button", {
    name: messages.legalReader.textSize,
  });
  await act(async () => {
    fireEvent.click(trigger);
  });
};

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
};

const resetNamed = (size: string) => `${size} · ${messages.common.resetZoom}`;

const saved = () => Number(screen.getByRole("status").textContent);

describe("the text settings in a reader's top row", () => {
  test("larger, smaller and the usual size are saved as they are chosen", async () => {
    await mount(1);
    await press(messages.common.zoomIn);
    expect(saved()).toBe(1.1);
    // The size is spoken as well as shown, and said again when it changes.
    expect(
      screen.getByRole("button", { name: resetNamed("110%") }).textContent,
    ).toBe("110%");
    expect(
      screen
        .getByRole("status")
        .ownerDocument.querySelector('[aria-live="polite"]')?.textContent,
    ).toBe("110%");

    await press(messages.common.zoomOut);
    await press(messages.common.zoomOut);
    expect(saved()).toBe(0.9);

    await press(resetNamed("90%"));
    expect(saved()).toBe(1);
  });

  test("the largest size offers no larger one", async () => {
    await mount(1);
    const largest = Math.max(...READER_TEXT_SCALES);
    // One press more than there are sizes, wherever it starts.
    for (const _ of READER_TEXT_SCALES) {
      await press(messages.common.zoomIn);
    }
    expect(saved()).toBe(largest);
  });
});
